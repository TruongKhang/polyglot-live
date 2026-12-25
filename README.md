<div align="center">
  <img src="src/ui/mark.svg" width="80" height="80" alt="Polyglot Live Logo" />

  <h1>Polyglot Live</h1>

  <p><strong>Real-time multilingual captions, room-range audio capture, offline diarized refinement, and multi-level AI summaries — on Windows &amp; iOS.</strong></p>

  <p>
    <a href="https://github.com/TruongKhang/polyglot-live/actions/workflows/eval.yml">
      <img src="https://github.com/TruongKhang/polyglot-live/actions/workflows/eval.yml/badge.svg" alt="CI &amp; Eval Status" />
    </a>
    <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11%20%C2%B7%20Electron-0f766e" alt="Windows 10/11 Electron" />
    <img src="https://img.shields.io/badge/Languages-34%20Languages-2563eb" alt="34 Languages" />
    <a href="https://github.com/TruongKhang/polyglot-live-ios">
      <img src="https://img.shields.io/badge/Companion-iOS%20App%20(iPhone%2013--17)-111827" alt="Polyglot Live iOS" />
    </a>
    <a href="LICENSE">
      <img src="https://img.shields.io/badge/License-BSL--1.1-f59e0b" alt="License: BSL-1.1" />
    </a>
  </p>

  <p>
    <a href="#why-polyglot-live">Why Polyglot Live</a> ·
    <a href="#speech-to-text-providers">STT Providers</a> ·
    <a href="#60-second-quick-start">Quick Start</a> ·
    <a href="#ecosystem">Ecosystem</a> ·
    <a href="#engineering--quality-bar">Quality &amp; Eval</a> ·
    <a href="#license">License</a>
  </p>
</div>

---

**Polyglot Live** turns any live meeting, lecture, interview, or cross-language conversation into clean, readable bilingual paragraphs — powered by Google Gemini and your choice of real-time speech-to-text engines, with **zero middleman servers** and **full local privacy**.

Built for real conference rooms and everyday workflows: quiet speakers across the table, noisy backgrounds, fast code-switching, long hour-plus meetings, and post-meeting review.

---

## Why Polyglot Live?

| Feature | What It Delivers |
| --- | --- |
| **Smooth Paragraph-First Live Translation** | Editorial bilingual paragraphs instead of choppy word-by-word boxes. **`LocalAgreement-2`** prefix stabilization prevents flickering rewrites, rolling context refines phrasing, and auto-scroll pauses cleanly whenever you scroll up (**Jump to latest ↓**). |
| **Hears Across the Room (Far-Field DSP)** | Zero-dependency pure-JS **256-pt STFT Wiener denoiser**, spectral-flatness VAD, and **Voice-Aware Adaptive AGC** (up to **+21.6 dB** lift with a `tanh` soft limiter). Switch instantly between **Voice focus**, **Room / Far-field**, and **Raw dialogue**. |
| **Source-Locked Hygiene (No Foreign-Language Bleed)** | Source-locked streaming ASR paired with multi-layer anti-hallucination and non-speech/music filters keeps meeting scripts clean — even during silence, hum, clicks, or background audio. |
| **Studio-Grade Offline Refinement from Saved Audio** | Every conversation records local WAV audio. Click **Improve script from audio** to run a **2-stage offline pipeline** (verbatim speaker-diarized transcription → full-context dialogue translation), with 1-click **Restore original** safety. |
| **Multi-Level AI Summaries** | Switch instantaneously between **Brief**, **Standard**, and **Detailed** summaries with hierarchical map-reduce chunking (up to **160,000 characters**), timestamped topic breakdowns, action items, open questions, and Markdown copy. |
| **Privacy-First BYOK + Cross-Device Google Drive Sync** | Direct client-to-API calls — your audio never touches a third-party server. Keys are encrypted locally with **Windows DPAPI** (`safeStorage`). Optional **PKCE Google Drive sync** keeps transcripts and on-demand audio synced between Windows and iPhone inside **your own** Google Drive. |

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

## 60-Second Quick Start

1. **Launch Polyglot Live** (Windows installer or run from source below).
2. Click **Connect your APIs** (or the top-right status pill) → click **Get free Gemini key ↗** → paste your key → **Save &amp; test**.
   - Keys are encrypted locally with Windows DPAPI (`%APPDATA%\polyglot-live\settings.json`) and never leave your machine in plaintext.
3. Choose **Spoken language** (34 supported languages or **Auto-detect**), **Translate into**, and **Listening range** (**Voice focus** for desk/mic, **Room / Far-field** for across-the-room meetings).
4. Click **Start listening** (`Ctrl+P` or `Ctrl+Enter`).
   - Hit **Pause** (`Ctrl+P`) anytime to immediately finalize and translate what was just spoken.
   - Open **Presentation view** for large audience-friendly captions or pin the window on top.
5. Click **End** to save to searchable **History** and open the **Brief / Standard / Detailed** summary page.
   - Optionally click **Improve script from audio** for speaker-diarized offline refinement, or export to **TXT**, **SRT**, or **JSON**.

---

## Ecosystem

| Platform | Repository | Highlights |
| --- | --- | --- |
| **Windows 10/11 Desktop** | [TruongKhang/polyglot-live](https://github.com/TruongKhang/polyglot-live) | Electron desktop app, NSIS installer, DPAPI key encryption, always-on-top &amp; Presentation view |
| **iOS (iPhone 13–17)** | [TruongKhang/polyglot-live-ios](https://github.com/TruongKhang/polyglot-live-ios) | Capacitor 7 + native Swift `AVAudioSession` &amp; Keychain, omnidirectional Far-Field capture, Share Sheet export, Safari PWA fallback |

Both apps share 100% DSP, hygiene, offline-refinement, summarization, and evaluation parity — and sync seamlessly via optional **Google Drive Sync** (see [docs/GOOGLE_DRIVE_SETUP.md](docs/GOOGLE_DRIVE_SETUP.md)).

---

## Engineering &amp; Quality Bar

Every pull request is gated by a **2-layer automated evaluation suite** and **strict zero-regression CI (`maxDrop = 0`)**:

- **Part 1 — CI Regression Gate (`PASS / FAIL`):** 8 deterministic suites covering Far-Field DSP (6 real-room gates), STT Hygiene &amp; Anti-Hallucination (28 regression + 2 blip cases), Live Streaming Pipeline, Offline 2-Stage Refinement, Multi-Level Summarization, History/Audio/Export, Drive Sync &amp; Security, and UI/IPC Parity + full unit tests.
- **Part 2 — Continuous Capability Benchmark (`0–100`):** Tracks honest headroom on hard stress tests (`acoustic_headroom`: `-15 dB` ultra-far-field, `250 ms` handoff, `200 ms` quiet replies, `120 BPM` beat immunity) and an untouched 24-case adversarial holdout (`unseen_hygiene_holdout`).
- **Part 3 — Optional Live Real-Audio AI Eval (`--live`):** Runs real Gemini end-to-end with CER, Diarization Turn-Boundary F1, Timestamp MAE, chrF 4-gram F1, and Gemini rubric/fact-checklist judges (reads `process.env.GEMINI_API_KEY` only).

Documentation:
- [Evaluation Guide](docs/EVAL_GUIDE.md)
- [Google Drive Sync Setup](docs/GOOGLE_DRIVE_SETUP.md)
- [Contributing &amp; PR Workflow](CONTRIBUTING.md)

---

## Develop or Rebuild from Source

```powershell
# Install dependencies & launch
pnpm install
node node_modules/electron/install.js
pnpm start

# Build Windows NSIS installer (.exe)
pnpm dist

# Feature branch & strict CI verification helper
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 start feat/my-change
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 verify
powershell -ExecutionPolicy Bypass -File .\scripts\pr-workflow.ps1 push
```

---

## Privacy &amp; Security

- **Direct connections:** Audio streams directly from your device to your chosen STT provider (Google Gemini, Groq, Deepgram, or Soniox). Transcripts are sent directly to Google Gemini (`generativelanguage.googleapis.com`) for translation and summarization.
- **Encrypted credentials:** API keys and Google Drive tokens are encrypted with Windows DPAPI (`safeStorage`) when **Remember API keys** is enabled, or kept in memory only.
- **User-owned cloud:** Google Drive sync is completely optional, uses OAuth 2.0 PKCE, and stores files solely in a visible `Polyglot Live` folder in your own Drive.

---

## License

Licensed under the **[Business Source License 1.1 (`BUSL-1.1`)](LICENSE)** — free for **personal, individual non-commercial use** and non-production development, testing, and evaluation.

- **Commercial / B2B production use**, paid redistribution (including commercial app stores/marketplaces), or offering Polyglot Live as a hosted/commercial service requires a separate **[Commercial License](COMMERCIAL_LICENSE.md)**.
- **Open-source conversion:** Each release automatically converts to **Apache License 2.0 (`Apache-2.0`)** on **2030-12-25** (or 4 years from its first public distribution under BSL 1.1, whichever comes first).
