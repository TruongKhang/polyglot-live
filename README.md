# Polyglot Live

A Windows desktop app that listens to a multilingual conversation and displays translated captions in real time. Google Gemini streams the translation into a configurable target language, paired with your choice of free Speech-to-Text (STT) services.

## Speech-to-Text options (Free tiers)

1. **Gemini Live Streaming (Default — Free tier, single API key)**
   Streams live audio over WebSocket (`gemini-transcribe-live-1`) using your same [Google AI Studio](https://aistudio.google.com/) Gemini API key so words and live translations appear while you speak. Automatically falls back to **Gemini Audio** if Live WebSocket access is unavailable on a key.
2. **Gemini Audio (Free tier, single API key)**
   Uses `gemini-3.6-flash` with adaptive local Voice Activity Detection (VAD) to transcribe and stream translations in a single call on natural pauses.
3. **Groq Whisper (Free daily tier)**
   Uses `whisper-large-v3-turbo` via [Groq Console](https://console.groq.com/) (free daily tier, no credit card required) with local VAD segmentation.
4. **Deepgram Nova-3 ($200 free credit)**
   Uses WebSocket streaming for sub-second interim captions and speaker labels via [Deepgram Console](https://console.deepgram.com/) ($200 free signup credit, no credit card required). For Korean speech on Deepgram Nova-3, choose **Korean** as the Spoken Language rather than **Auto-detect**.

## Install and use

1. Open **Polyglot Live** (or run from source with Electron).
2. Open **Connect your APIs**. Click **Get free Gemini key ↗** to create a key at [Google AI Studio](https://aistudio.google.com/apikey), paste it into **Gemini API key**, and choose your **Speech-to-text service** (**Gemini Live Streaming** is selected by default).
3. Choose **Save & test**, then close settings. Keys are remembered automatically using Windows DPAPI encryption unless unchecked.
4. Choose **Spoken language** (e.g., Korean or Auto-detect) and **Translate into** (e.g., English), then click **Start listening** (**Ctrl+P** or **Ctrl+Enter**) whenever you are ready to begin.
5. Use **Pause / Resume** (**Ctrl+P**) anytime: clicking **Pause** immediately finalizes and translates what you just spoke and mutes capture until you click **Resume**.
6. Click **End** when finished to close the conversation, save it to **History**, and open the **Summary** page — with a **View full script** toggle to inspect the full bilingual transcript.
7. Open **History** in the sidebar anytime to search and revisit past conversation summaries and scripts, or click **New conversation** to set up a new language pair and start fresh when ready.

## Behavior

- Microphone audio is captured as mono 16-bit PCM at 16 kHz in 64 ms packets.
- **Gemini Live Streaming** (`gemini-transcribe-live-1`) and **Deepgram Nova-3** stream audio continuously over WebSocket, requesting interim Gemini translations as you speak and finalizing each turn automatically—or immediately when you press **Pause**.
- **Gemini Audio** (`gemini-3.6-flash`) and **Groq Whisper** detect speech boundaries with adaptive local VAD and stream translations via Gemini SSE.
- **Presentation view** shows large translated captions. The pin button keeps the app above other windows.
- Export bilingual text (TXT), JSON, or translated SRT subtitles.

## Privacy and credentials

Audio is sent directly from the app to your selected speech-to-text provider (Google Gemini, Groq, or Deepgram). Recognized speech and up to five earlier segments are sent to Google Gemini (`generativelanguage.googleapis.com`) over HTTPS for translation. Provider free-tier retention and rate-limit policies apply.

When **Remember API keys** is enabled, Electron `safeStorage` encrypts the keys using Windows DPAPI under the signed-in Windows user (`%APPDATA%\polyglot-live\settings.json`). Otherwise keys are kept only in memory. **Forget keys** removes the saved credentials.

Environment variables `GEMINI_API_KEY` (or `GOOGLE_API_KEY`), `GROQ_API_KEY`, and `DEEPGRAM_API_KEY` may also supply keys in the main process.

## Develop or rebuild

```powershell
pnpm install
node node_modules/electron/install.js
pnpm start
pnpm check
pnpm test
pnpm dist
```

Source structure:

- `src/main.cjs`: native window, microphone permissions, encrypted settings, history/summarization IPC, export dialogs, and restricted IPC bridge.
- `src/history.cjs`: persistent local conversation history store (`history.json`) with atomic writes and schema validation.
- `src/vad.cjs`: adaptive energy-based Voice Activity Detector and RIFF/WAVE PCM encoder.
- `src/speech.cjs`: multi-provider STT session (Gemini Live Streaming, Gemini Audio, Groq Whisper, Deepgram Nova-3), pause-flush/resume-reconnect, live source switching, and translation queue.
- `src/core.cjs`: Gemini SSE streaming translation, single-pass audio+translation streaming, Groq STT REST helper, bounded translation queue, settings validation, and transcript export.
- `src/preload.cjs`: restricted bridge between the isolated screen and main process.
- `src/ui/`: local interface and 64 ms AudioWorklet microphone capture.
- `test/`: unit tests using simulated provider responses without paid API calls.

## API references

- [Google Gemini Live API (`BidiGenerateContent` & `gemini-transcribe-live-1`)](https://ai.google.dev/gemini-api/docs/live)
- [Google Gemini API (`streamGenerateContent` & `generateContent`)](https://ai.google.dev/api/generate-content)
- [Groq Whisper Speech-to-Text API](https://console.groq.com/docs/speech-to-text)
- [Deepgram Nova-3 live audio protocol](https://developers.deepgram.com/reference/speech-to-text/listen-streaming)
- [Electron encrypted credential storage](https://www.electronjs.org/docs/latest/api/safe-storage)
