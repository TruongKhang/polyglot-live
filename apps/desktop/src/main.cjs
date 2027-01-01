'use strict';
const { app, BrowserWindow, ipcMain, session, safeStorage, dialog, protocol, net, shell } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pathToFileURL } = require('node:url');
const {
  LANGUAGES,
  STT_PROVIDERS,
  SUMMARY_LEVELS,
  DEFAULT_SUMMARY_LEVEL,
  normalizeSummaryLevel,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_POLISH_MODEL,
  GEMINI_LIVE_STT_MODEL,
  GEMINI_LIVE_TRANSLATE_MODEL,
  ModelHealthTracker,
  isTwoWayPair,
  resolveTwoWayRouting,
  translationModelForAttempt,
  normalizeSettings,
  exportTranscript,
  summarizeConversation,
  transcribeAudioOffline,
  TranslationQueue,
  translate,
} = require('./core.cjs');
const { HistoryStore } = require('./history.cjs');
const { SessionAudioRecorder, AudioStore } = require('./audio-store.cjs');
const { SpeechSession } = require('./speech.cjs');
const {
  generatePkcePair,
  buildGoogleAuthUrl,
  exchangeAuthCode,
  DriveSyncManager,
} = require('./drive-sync.cjs');

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
if (process.argv.includes('--qa')) app.setPath('userData', path.join(process.cwd(), 'qa', 'profile'));
app.setAppUserModelId('com.polyglotlive.desktop');

const MAX_IMPORT_AUDIO_BYTES = 150 * 1024 * 1024;
const MAX_INLINE_CHUNK_BYTES = 18 * 1024 * 1024;

let window, speech, historyStore, audioStore, driveSync, settings = normalizeSettings(), keys = { gemini: '', deepgram: '', groq: '', soniox: '' };
let googleClientSecret = '';
let driveAuthCache = null;
let sessionRecorder = null;
let lastFinalizedAudio = null;
let storageWarning = '';
const history = new Map();
const offlineModelHealth = new ModelHealthTracker({ cooldownMs: 60000, timeoutCooldownMs: 300000 });
let retryQueue;
const uiURL = 'app://polyglot/index.html';
const KEY_PAGES = {
  gemini: 'https://aistudio.google.com/apikey',
  groq: 'https://console.groq.com/keys',
  deepgram: 'https://console.deepgram.com/',
  soniox: 'https://console.soniox.com/',
  googleCloud: 'https://console.cloud.google.com/apis/credentials',
};
const configPath = () => path.join(app.getPath('userData'), 'settings.json');
const driveStatePath = () => path.join(app.getPath('userData'), 'drive-sync-state.json');

function readDriveSyncState() {
  try {
    return JSON.parse(fs.readFileSync(driveStatePath(), 'utf8'));
  } catch {
    return { folders: null, pendingDeletes: {}, lastSyncAt: '' };
  }
}

function writeDriveSyncState(state) {
  try {
    const target = driveStatePath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch { /* ignore */ }
}

function readSettings() {
  try {
    const stored = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    settings = normalizeSettings(stored);
    if (stored.encryptedKeys && safeStorage.isEncryptionAvailable()) {
      const decrypted = JSON.parse(safeStorage.decryptString(Buffer.from(stored.encryptedKeys, 'base64')));
      keys = {
        gemini: typeof decrypted?.gemini === 'string' ? decrypted.gemini : '',
        deepgram: typeof decrypted?.deepgram === 'string' ? decrypted.deepgram : '',
        groq: typeof decrypted?.groq === 'string' ? decrypted.groq : '',
        soniox: typeof decrypted?.soniox === 'string' ? decrypted.soniox : '',
      };
    }
    if (stored.encryptedDriveClientSecret && safeStorage.isEncryptionAvailable()) {
      try {
        googleClientSecret = safeStorage.decryptString(Buffer.from(stored.encryptedDriveClientSecret, 'base64'));
      } catch { googleClientSecret = ''; }
    }
    if (stored.encryptedDriveAuth && safeStorage.isEncryptionAvailable()) {
      try {
        const parsedAuth = JSON.parse(safeStorage.decryptString(Buffer.from(stored.encryptedDriveAuth, 'base64')));
        if (parsedAuth && typeof parsedAuth === 'object') driveAuthCache = parsedAuth;
      } catch { driveAuthCache = null; }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') storageWarning = 'Saved settings could not be opened. Please enter your keys again.';
  }
  if (!safeStorage.isEncryptionAvailable()) settings.remember = false;
  keys.gemini = keys.gemini || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
  keys.deepgram = keys.deepgram || process.env.DEEPGRAM_API_KEY || '';
  keys.groq = keys.groq || process.env.GROQ_API_KEY || '';
  keys.soniox = keys.soniox || process.env.SONIOX_API_KEY || '';
}

function publicSettings() {
  return {
    ...settings,
    hasGemini: !!keys.gemini,
    hasDeepgram: !!keys.deepgram,
    hasGroq: !!keys.groq,
    hasSoniox: !!keys.soniox,
    hasGoogleClientSecret: !!googleClientSecret,
    driveStatus: driveSync ? driveSync.getStatus() : { connected: false, email: '', displayName: '', syncing: false, lastSyncAt: '', needsReconnect: false, error: '', folderName: 'Polyglot Live' },
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
    storageWarning,
    languages: LANGUAGES,
    sttProviders: STT_PROVIDERS,
    summaryLevels: SUMMARY_LEVELS,
  };
}

function persistSettings() {
  const data = { ...settings };
  if (settings.remember) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encryption is unavailable. Turn off Remember API keys to use them for this session.');
    data.encryptedKeys = safeStorage.encryptString(JSON.stringify(keys)).toString('base64');
  }
  if (safeStorage.isEncryptionAvailable()) {
    if (googleClientSecret) {
      data.encryptedDriveClientSecret = safeStorage.encryptString(googleClientSecret).toString('base64');
    }
    if (driveAuthCache) {
      data.encryptedDriveAuth = safeStorage.encryptString(JSON.stringify(driveAuthCache)).toString('base64');
    }
  }
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  const temporary = configPath() + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, configPath());
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function runDesktopGoogleOAuth({ clientId, clientSecret = '' }) {
  const cleanClientId = String(clientId || '').trim();
  if (!cleanClientId) {
    throw new Error('Enter your Google OAuth Client ID first.');
  }
  const pkce = await generatePkcePair();
  let server;
  let timeoutTimer;
  try {
    const authResult = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        try { server?.close(); } catch {}
        fn(val);
      };

      server = http.createServer((req, res) => {
        try {
          const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
          if (reqUrl.pathname !== '/oauth2callback') {
            res.writeHead(404, { 'content-type': 'text/plain' });
            res.end('Not found');
            return;
          }
          const errorParam = reqUrl.searchParams.get('error');
          const stateParam = reqUrl.searchParams.get('state');
          const codeParam = reqUrl.searchParams.get('code');
          if (errorParam) {
            res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html><html><body style="font-family:Segoe UI,sans-serif;padding:40px;background:#f7f8f5;color:#1e302b"><h2>Sign-in cancelled</h2><p>${escapeHtml(errorParam)}. You can close this window.</p></body></html>`);
            done(reject, new Error(`Google sign-in was cancelled (${errorParam}).`));
            return;
          }
          if (!codeParam || stateParam !== pkce.state) {
            res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><body style="font-family:Segoe UI,sans-serif;padding:40px;background:#f7f8f5;color:#1e302b"><h2>Sign-in failed</h2><p>Invalid OAuth state or missing authorization code. Please try again.</p></body></html>');
            done(reject, new Error('Invalid OAuth callback state.'));
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><body style="font-family:Segoe UI,sans-serif;padding:40px;background:#f7f8f5;color:#234f42"><h2>Connected to Google Drive</h2><p>You can close this tab and return to Polyglot Live.</p></body></html>');
          done(resolve, { code: codeParam });
        } catch (err) {
          done(reject, err);
        }
      });

      server.on('error', err => done(reject, err));
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
        timeoutTimer = setTimeout(() => {
          done(reject, new Error('Google sign-in timed out. Please try again.'));
        }, 180_000);
        const authUrl = buildGoogleAuthUrl({
          clientId: cleanClientId,
          redirectUri,
          codeChallenge: pkce.challenge,
          state: pkce.state,
        });
        Promise.resolve(shell.openExternal(authUrl)).catch(err => done(reject, err));
        // Store redirectUri on server for token exchange after resolution.
        server._polyglotRedirectUri = redirectUri;
      });
    });

    const redirectUri = server?._polyglotRedirectUri;
    const tokens = await exchangeAuthCode({
      code: authResult.code,
      clientId: cleanClientId,
      clientSecret,
      codeVerifier: pkce.verifier,
      redirectUri,
    });
    return tokens;
  } finally {
    clearTimeout(timeoutTimer);
    try { server?.close(); } catch {}
  }
}

function send(event) {
  if (event.type === 'segment' && event.segment.final) {
    const prev = history.get(event.segment.id);
    history.set(
      event.segment.id,
      prev
        ? { ...prev, ...event.segment, start: Math.min(prev.start ?? event.segment.start, event.segment.start ?? prev.start) }
        : { ...event.segment },
    );
  }
  if (window && !window.isDestroyed()) window.webContents.send('app:event', event);
}

function makeRetryQueue() {
  return new TranslationQueue(
    job => {
      const twoWay = isTwoWayPair(settings.source, settings.target, Boolean(settings.twoWay));
      return translate({
        ...job,
        source: twoWay ? (job.language || settings.source) : settings.source,
        ...(twoWay ? {
          twoWay: true,
          twoWayPair: [settings.source, settings.target],
          twoWayAmbiguous: Boolean(job.twoWayAmbiguous),
        } : {}),
        refineContext: false,
        customVocabulary: settings.customVocabulary,
        model: translationModelForAttempt(settings.model, job.attempt || 0),
        timeoutMs: (job.attempt || 0) === 0 ? 6000 : 8000,
        key: keys.gemini,
      });
    },
    send,
    2,
    { maxActiveFinal: 2, maxRateLimitRetries: 3, usesModelFallback: true, fallbackRetryMs: 250 },
  );
}

function validateRequiredKeys() {
  if (settings.sttProvider === 'soniox') {
    if (!keys.soniox) throw new Error('Add your Soniox API key in Connection settings, or switch STT to Gemini Live.');
    return;
  }
  if (!keys.gemini) throw new Error('Add your Gemini API key in Connection settings first.');
  if (settings.sttProvider === 'groq' && !keys.groq) {
    throw new Error('Add your Groq API key in Connection settings, or switch STT to Gemini Audio.');
  }
  if (settings.sttProvider === 'deepgram' && !keys.deepgram) {
    throw new Error('Add your Deepgram API key in Connection settings, or switch STT to Gemini Audio.');
  }
}

function trusted(event) {
  if (!window || event.sender.id !== window.webContents.id || event.senderFrame?.url !== uiURL) throw new Error('Untrusted app request.');
}

function handle(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    trusted(event);
    try { return { ok: true, value: await handler(...args) }; }
    catch (error) { return { ok: false, error: error.message || 'This action could not be completed.' }; }
  });
}

function registerIPC() {
  handle('settings:get', publicSettings);
  handle('settings:save', input => {
    if (speech && !speech.closed) throw new Error('Stop listening before changing connection settings.');
    if (!input || typeof input !== 'object') throw new Error('Invalid settings.');
    const nextKeys = { ...keys };
    for (const name of ['gemini', 'deepgram', 'groq', 'soniox']) {
      if (typeof input[name] === 'string' && input[name].trim()) {
        if (input[name].length > 2048 || /[\r\n]/.test(input[name])) throw new Error('The API key contains invalid characters.');
        nextKeys[name] = input[name].trim();
      }
    }
    const oldKeys = keys, oldSettings = settings, oldDriveSecret = googleClientSecret;
    keys = nextKeys;
    settings = normalizeSettings({ ...settings, ...input });
    if (typeof input.googleClientSecret === 'string' && input.googleClientSecret.trim()) {
      if (input.googleClientSecret.length > 2048 || /[\r\n]/.test(input.googleClientSecret)) {
        throw new Error('Google Client Secret contains invalid characters.');
      }
      googleClientSecret = input.googleClientSecret.trim();
    }
    try { persistSettings(); } catch (error) { keys = oldKeys; settings = oldSettings; googleClientSecret = oldDriveSecret; throw error; }
    speech?.dispose(); speech = null;
    retryQueue?.dispose(); retryQueue = makeRetryQueue();
    storageWarning = '';
    return publicSettings();
  });

  handle('settings:noiseMode', mode => {
    if (!['voice-focus', 'far-field', 'raw-dialogue'].includes(mode)) throw new Error('Invalid audio mode.');
    settings.noiseMode = mode;
    persistSettings();
    return publicSettings();
  });

  handle('settings:forget', () => {
    if (speech && !speech.closed) throw new Error('Stop listening first.');
    speech?.dispose(); speech = null;
    retryQueue?.dispose(); retryQueue = makeRetryQueue();
    keys = { gemini: '', deepgram: '', groq: '', soniox: '' };
    settings.remember = false;
    persistSettings();
    return publicSettings();
  });

  handle('settings:test', async () => {
    if (settings.sttProvider === 'soniox') {
      if (!keys.soniox) throw new Error('Save your Soniox API key first.');
      const WebSocket = require('ws');
      await new Promise((resolve, reject) => {
        const socket = new WebSocket('wss://stt-rt.soniox.com/transcribe-websocket', { handshakeTimeout: 12000 });
        const timer = setTimeout(() => { socket.terminate(); reject(new Error('Soniox connection timed out.')); }, 13000);
        socket.on('error', () => { clearTimeout(timer); reject(new Error('Soniox connection failed. Check your network.')); });
        socket.on('open', () => {
          socket.send(JSON.stringify({
            api_key: keys.soniox,
            model: 'stt-rt-v6',
            audio_format: 'pcm_s16le',
            sample_rate: 16000,
            num_channels: 1,
          }));
          socket.send('');
        });
        socket.on('message', data => {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.error_code) {
              clearTimeout(timer);
              socket.terminate();
              reject(new Error(msg.error_message || `Soniox error (${msg.error_code}).`));
            } else {
              clearTimeout(timer);
              socket.close();
              resolve();
            }
          } catch { /* ignore */ }
        });
        socket.on('close', () => { clearTimeout(timer); resolve(); });
      });
      return 'Soniox real-time STT + translation connection is working.';
    }
    if (!keys.gemini) throw new Error('Save your Gemini API key first.');
    if (settings.sttProvider === 'groq' && !keys.groq) throw new Error('Save your Groq API key first.');
    if (settings.sttProvider === 'deepgram' && !keys.deepgram) throw new Error('Save your Deepgram API key first.');

    const geminiRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(settings.model)}`, {
      headers: { 'x-goog-api-key': keys.gemini },
      signal: AbortSignal.timeout(15000),
    });
    if (!geminiRes.ok) {
      if (geminiRes.status === 404) throw new Error(`Gemini model "${settings.model}" was not found. Check the model name.`);
      if (geminiRes.status === 401 || geminiRes.status === 403 || geminiRes.status === 400) {
        throw new Error(`Gemini rejected the API key (HTTP ${geminiRes.status}).`);
      }
      throw new Error(`Gemini connection failed (HTTP ${geminiRes.status}). Check your key and network.`);
    }

    if (settings.sttProvider === 'groq') {
      const groqRes = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${keys.groq}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!groqRes.ok) throw new Error(`Groq connection failed (HTTP ${groqRes.status}). Check your Groq API key.`);
      return 'Gemini + Groq Whisper connections are working.';
    }

    if (settings.sttProvider === 'deepgram') {
      const WebSocket = require('ws');
      const lang = settings.source === 'auto' ? 'multi' : settings.source;
      await new Promise((resolve, reject) => {
        const socket = new WebSocket(`wss://api.deepgram.com/v1/listen?model=nova-3&language=${encodeURIComponent(lang)}`, {
          headers: { Authorization: `Token ${keys.deepgram}` },
          handshakeTimeout: 15000,
        });
        const timer = setTimeout(() => { socket.terminate(); reject(new Error('Deepgram connection timed out.')); }, 16000);
        socket.on('error', () => { clearTimeout(timer); reject(new Error('Deepgram connection failed. Check your key and credits.')); });
        socket.on('unexpected-response', (_request, res) => { res.resume(); clearTimeout(timer); socket.terminate(); reject(new Error(`Deepgram rejected the key (HTTP ${res.statusCode}).`)); });
        socket.on('open', () => { clearTimeout(timer); socket.send(JSON.stringify({ type: 'CloseStream' })); socket.close(); resolve(); });
      });
      return 'Gemini + Deepgram connections are working.';
    }

    if (settings.sttProvider === 'gemini-live-translate') {
      const WebSocket = require('ws');
      const liveOk = await new Promise((resolve, reject) => {
        const socket = new WebSocket('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent', {
          headers: { 'x-goog-api-key': keys.gemini },
          handshakeTimeout: 10000,
        });
        const timer = setTimeout(() => { socket.terminate(); resolve(false); }, 10000);
        socket.on('error', () => { clearTimeout(timer); resolve(false); });
        socket.on('unexpected-response', (_req, res) => {
          res.resume();
          clearTimeout(timer);
          socket.terminate();
          if (res.statusCode === 401 || res.statusCode === 403) reject(new Error(`Gemini rejected the API key (HTTP ${res.statusCode}).`));
          else resolve(false);
        });
        socket.on('open', () => {
          socket.send(JSON.stringify({
            setup: {
              model: `models/${GEMINI_LIVE_TRANSLATE_MODEL}`,
              generationConfig: {
                responseModalities: ['AUDIO'],
                translationConfig: { targetLanguageCode: settings.target || 'en' },
              },
              inputAudioTranscription: {},
              outputAudioTranscription: {},
            },
          }));
        });
        socket.on('message', data => {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.setupComplete !== undefined) {
              clearTimeout(timer);
              socket.close();
              resolve(true);
            } else if (msg.error) {
              clearTimeout(timer);
              socket.terminate();
              resolve(false);
            }
          } catch { /* ignore non-JSON */ }
        });
        socket.on('close', () => { clearTimeout(timer); resolve(false); });
      });
      return liveOk
        ? 'Gemini Live Translate (single-hop) is working.'
        : 'Gemini translation is working (Gemini Live Translate unavailable on this key; app will auto-fallback to Gemini Live Streaming).';
    }

    if (settings.sttProvider === 'gemini-live') {
      const WebSocket = require('ws');
      const liveOk = await new Promise((resolve, reject) => {
        const socket = new WebSocket('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent', {
          headers: { 'x-goog-api-key': keys.gemini },
          handshakeTimeout: 10000,
        });
        const timer = setTimeout(() => { socket.terminate(); resolve(false); }, 10000);
        socket.on('error', () => { clearTimeout(timer); resolve(false); });
        socket.on('unexpected-response', (_req, res) => {
          res.resume();
          clearTimeout(timer);
          socket.terminate();
          if (res.statusCode === 401 || res.statusCode === 403) reject(new Error(`Gemini rejected the API key (HTTP ${res.statusCode}).`));
          else resolve(false);
        });
        socket.on('open', () => {
          socket.send(JSON.stringify({
            setup: {
              model: `models/${GEMINI_LIVE_STT_MODEL}`,
              generationConfig: { responseModalities: ['TEXT'] },
              inputAudioTranscription: {},
            },
          }));
        });
        socket.on('message', data => {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.setupComplete !== undefined) {
              clearTimeout(timer);
              socket.close();
              resolve(true);
            } else if (msg.error) {
              clearTimeout(timer);
              socket.terminate();
              resolve(false);
            }
          } catch { /* ignore non-JSON */ }
        });
        socket.on('close', () => { clearTimeout(timer); resolve(false); });
      });
      return liveOk
        ? 'Gemini Live streaming + Gemini translation are working.'
        : 'Gemini translation is working (Gemini Live unavailable on this key; app will auto-fallback to Gemini Audio).';
    }

    return 'Gemini API connection is working (translation + audio).';
  });

  handle('speech:start', async input => {
    validateRequiredKeys();
    if (speech && !speech.closed) throw new Error('A listening session is already running.');
    if (![16000, 22050, 24000, 32000, 44100, 48000, 96000].includes(input?.sampleRate)) throw new Error('This microphone sample rate is not supported.');
    speech?.dispose();
    sessionRecorder?.discard();
    if (lastFinalizedAudio?.filePath) {
      try { fs.unlinkSync(lastFinalizedAudio.filePath); } catch {}
    }
    lastFinalizedAudio = null;
    sessionRecorder = new SessionAudioRecorder(audioStore.recordingsDir, input.sampleRate, 1);
    speech = new SpeechSession(settings, keys, send);
    try { await speech.start(input.sampleRate, input.offset); } catch (error) {
      speech.dispose(); speech = null;
      sessionRecorder?.discard(); sessionRecorder = null;
      throw error;
    }
    return true;
  });

  ipcMain.on('speech:audio', (event, data, rawData) => {
    try {
      trusted(event);
      if (speech && !speech.closed && !speech.paused) sessionRecorder?.append(rawData || data);
      speech?.audio(data);
    } catch { /* Reject untrusted frames. */ }
  });
  handle('speech:pause', () => { speech?.pause(); return true; });
  handle('speech:resume', async () => { await speech?.resume(); return true; });
  handle('speech:stop', () => {
    speech?.stop();
    if (sessionRecorder) {
      const finalized = sessionRecorder.finalize();
      sessionRecorder = null;
      if (finalized) {
        if (lastFinalizedAudio?.filePath) {
          try { fs.unlinkSync(lastFinalizedAudio.filePath); } catch {}
        }
        lastFinalizedAudio = finalized;
      }
    }
    return true;
  });
  handle('speech:hasPendingAudio', () => Boolean(lastFinalizedAudio || sessionRecorder?.hasAudio()));
  handle('speech:reset', () => {
    speech?.dispose(); speech = null;
    sessionRecorder?.discard(); sessionRecorder = null;
    if (lastFinalizedAudio?.filePath) {
      try { fs.unlinkSync(lastFinalizedAudio.filePath); } catch {}
    }
    lastFinalizedAudio = null;
    retryQueue?.dispose(); retryQueue = makeRetryQueue();
    history.clear();
    return true;
  });

  handle('speech:target', async target => {
    if (!Object.hasOwn(LANGUAGES, target)) throw new Error('Invalid target language.');
    settings.target = target;
    settings.twoWay = isTwoWayPair(settings.source, settings.target, Boolean(settings.twoWay));
    persistSettings();
    await speech?.setTarget(target);
    return true;
  });

  handle('speech:source', async source => {
    if (source !== 'auto' && !Object.hasOwn(LANGUAGES, source)) throw new Error('Invalid spoken language.');
    settings.source = source;
    settings.twoWay = isTwoWayPair(settings.source, settings.target, Boolean(settings.twoWay));
    persistSettings();
    await speech?.setSource(source);
    return true;
  });

  handle('speech:twoWay', async twoWay => {
    const requested = Boolean(twoWay);
    if (requested && !isTwoWayPair(settings.source, settings.target, true)) {
      throw new Error('Choose two different spoken languages to enable Auto two-way mode.');
    }
    settings.twoWay = requested;
    persistSettings();
    await speech?.setTwoWay(requested);
    return { source: settings.source, target: settings.target, twoWay: settings.twoWay };
  });

  handle('speech:languages', async input => {
    const source = input?.source;
    const target = input?.target;
    if (source !== 'auto' && !Object.hasOwn(LANGUAGES, source)) throw new Error('Invalid spoken language.');
    if (!Object.hasOwn(LANGUAGES, target)) throw new Error('Invalid target language.');
    const nextTwoWay = input?.twoWay !== undefined ? Boolean(input.twoWay) : Boolean(settings.twoWay);
    settings.source = source;
    settings.target = target;
    settings.twoWay = isTwoWayPair(source, target, nextTwoWay);
    persistSettings();
    await speech?.setLanguages(source, target, settings.twoWay);
    return { source: settings.source, target: settings.target, twoWay: settings.twoWay };
  });

  handle('speech:retry', id => {
    if (!keys.gemini) throw new Error('Add your Gemini API key in Connection settings.');
    const previous = typeof id === 'string' ? history.get(id) : null;
    if (!previous) throw new Error('This caption is not available for retry.');
    const twoWay = isTwoWayPair(settings.source, settings.target, Boolean(settings.twoWay));
    const dir = twoWay
      ? resolveTwoWayRouting(previous.text, settings.source, settings.target, previous.language)
      : { language: previous.language, target: settings.target, ambiguous: false };
    const segment = {
      ...previous,
      language: dir.language,
      target: dir.target,
      ...(dir.ambiguous ? { twoWayAmbiguous: true } : {}),
    };
    speech?.queue.cancel(id);
    send({ type: 'segment', segment });
    retryQueue.submit(segment, []);
    return true;
  });

  handle('window:pin', value => { window.setAlwaysOnTop(value === true); return window.isAlwaysOnTop(); });
  handle('external:open', async provider => {
    if (!Object.hasOwn(KEY_PAGES, provider)) throw new Error('Unsupported link.');
    await shell.openExternal(KEY_PAGES[provider]);
    return true;
  });

  handle('transcript:export', async ({ segments, format }) => {
    if (!['txt', 'json', 'srt'].includes(format) || !Array.isArray(segments) || segments.length > 20000) throw new Error('Invalid transcript export.');
    const clean = segments.filter(s => s && typeof s.text === 'string').map(s => ({
      text: s.text.slice(0, 10000),
      translation: typeof s.translation === 'string' ? s.translation.slice(0, 16000) : '',
      speaker: Number.isInteger(s.speaker) ? s.speaker : null,
      target: String(s.target || '').slice(0, 15),
      start: Number.isFinite(s.start) ? Math.max(0, s.start) : 0,
      end: Number.isFinite(s.end) ? Math.max(0, s.end) : 0,
      final: s.final === true,
      done: s.done === true,
      unconfirmed: s.unconfirmed === true,
    }));
    const result = await dialog.showSaveDialog(window, {
      title: 'Export conversation',
      defaultPath: `Polyglot-${new Date().toISOString().slice(0, 10)}.${format}`,
      filters: [{ name: format === 'srt' ? 'SubRip captions' : format === 'json' ? 'JSON transcript' : 'Text transcript', extensions: [format] }],
    });
    if (result.canceled || !result.filePath) return false;
    fs.writeFileSync(result.filePath, exportTranscript(clean, format), 'utf8');
    return true;
  });

  handle('history:list', () => historyStore.list());
  handle('history:get', id => {
    if (typeof id !== 'string' || !id) throw new Error('Invalid conversation ID.');
    const item = historyStore.get(id);
    if (!item) throw new Error('Conversation not found.');
    return item;
  });
  handle('history:save', input => {
    const hasSegments = input && Array.isArray(input.segments) && input.segments.length > 0;
    const pendingAudio = lastFinalizedAudio;
    if (!hasSegments && !pendingAudio) {
      throw new Error('Cannot save an empty conversation.');
    }
    const id = typeof input?.id === 'string' && /^conv-[a-z0-9-]{1,64}$/i.test(input.id)
      ? input.id
      : `conv-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    let audioMeta = input?.audio || null;
    if (pendingAudio) {
      try {
        audioMeta = audioStore.attachTempFile(id, pendingAudio);
      } catch {
        audioMeta = null;
      }
      lastFinalizedAudio = null;
    }
    const duration = Math.max(Number(input?.duration) || 0, Number(audioMeta?.durationSec) || 0);
    const saved = historyStore.save({
      ...input,
      id,
      duration,
      segments: hasSegments ? input.segments : [],
      audio: audioMeta,
    });
    if (driveSync && settings.googleDriveSyncEnabled !== false) {
      void driveSync.pushConversation(saved.id);
    }
    return saved;
  });
  handle('history:audioUrl', id => {
    if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
    const record = historyStore.get(id);
    if (!record) return null;
    const resolved = audioStore.resolveFile(id, record.audio);
    if (!resolved) {
      if (record.cloud?.audioFileId || (record.audio && driveSync?.isConnected())) {
        return {
          url: '',
          availableInCloud: true,
          mimeType: record.audio?.mimeType || 'audio/wav',
          ext: record.audio?.ext || 'wav',
          sizeBytes: record.audio?.sizeBytes || 0,
          durationSec: record.audio?.durationSec || record.duration || 0,
          source: record.audio?.source || 'recorded',
          originalName: record.audio?.originalName || '',
        };
      }
      return null;
    }
    return {
      url: `app://polyglot/recordings/${encodeURIComponent(id)}`,
      availableInCloud: false,
      mimeType: resolved.mimeType,
      ext: resolved.ext,
      sizeBytes: resolved.sizeBytes,
      durationSec: record.audio?.durationSec || record.duration || 0,
      source: record.audio?.source || 'recorded',
      originalName: record.audio?.originalName || '',
    };
  });
  handle('history:exportAudio', async id => {
    if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
    const record = historyStore.get(id);
    if (!record) throw new Error('Conversation not found.');
    let resolved = audioStore.resolveFile(id, record.audio);
    if (!resolved && record.cloud?.audioFileId && driveSync) {
      await driveSync.ensureLocalAudio(id);
      resolved = audioStore.resolveFile(id, record.audio);
    }
    if (!resolved) throw new Error('No saved audio found for this conversation.');
    const safeTitle = String(record.title || 'Polyglot')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
      .replace(/\s+/g, '-')
      .slice(0, 60) || 'Polyglot';
    const dateStamp = (record.createdAt || new Date().toISOString()).slice(0, 10);
    const result = await dialog.showSaveDialog(window, {
      title: 'Export conversation audio',
      defaultPath: `${safeTitle}-${dateStamp}.${resolved.ext}`,
      filters: [{ name: `${resolved.ext.toUpperCase()} audio`, extensions: [resolved.ext] }],
    });
    if (result.canceled || !result.filePath) return false;
    fs.copyFileSync(resolved.filePath, result.filePath);
    return true;
  });
  handle('history:refineAudio', async input => {
    if (!keys.gemini) throw new Error('Add your Gemini API key in Connection settings.');
    const id = typeof input === 'string' ? input : input?.id;
    if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
    const record = historyStore.get(id);
    if (!record) throw new Error('Conversation not found.');
    let audio = audioStore.readBuffer(id, record.audio);
    if (!audio && record.cloud?.audioFileId && driveSync) {
      await driveSync.ensureLocalAudio(id);
      audio = audioStore.readBuffer(id, record.audio);
    }
    if (!audio) throw new Error('No saved audio found for this conversation.');

    const chunks = Array.isArray(input?.chunks) && input.chunks.length > 0
      ? input.chunks.map(c => {
        const b = Buffer.from(c?.bytes || 0);
        if (!b.byteLength || b.byteLength > MAX_INLINE_CHUNK_BYTES) {
          throw new Error('Audio chunk exceeds the 18 MB inline upload limit.');
        }
        return {
          bytes: b,
          startSec: Number.isFinite(c.startSec) ? c.startSec : 0,
          durationSec: Number.isFinite(c.durationSec) ? c.durationSec : 0,
          mimeType: typeof c.mimeType === 'string' ? c.mimeType : 'audio/wav',
        };
      })
      : null;

    const source = (input?.source === 'auto' || Object.hasOwn(LANGUAGES, input?.source)) ? input.source : record.source;
    const target = Object.hasOwn(LANGUAGES, input?.target) ? input.target : record.target;
    const twoWay = isTwoWayPair(
      source,
      target,
      input?.twoWay !== undefined ? Boolean(input.twoWay) : Boolean(record.twoWay),
    );
    const model = settings.polishModel || settings.model || DEFAULT_POLISH_MODEL;
    const fallbackModels = [...new Set([settings.polishModel, settings.model, DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'].filter(Boolean))];

    const result = await transcribeAudioOffline({
      audioBytes: audio.bytes,
      mimeType: audio.mimeType,
      chunks,
      source,
      target,
      twoWay,
      customVocabulary: settings.customVocabulary,
      model,
      fallbackModels,
      modelHealth: offlineModelHealth,
      key: keys.gemini,
      onProgress: progress => send({ type: 'refine-progress', id, ...progress }),
    });

    if (result.segments.length === 0) {
      throw new Error(
        record.segments.length > 0
          ? 'Gemini did not detect clear speech in the saved audio. Your original script was kept unchanged.'
          : 'No clear speech was detected in the saved audio.',
      );
    }

    const audioDuration = Number(record.audio?.durationSec) || 0;
    const maxSegEnd = result.segments.reduce((m, s) => Math.max(m, s.end || 0), 0);
    const nextDuration = audioDuration > 0 ? audioDuration : Math.max(record.duration || 0, maxSegEnd);
    const updated = historyStore.updateSegments(id, result.segments, {
      source,
      target,
      twoWay,
      duration: nextDuration,
      summaryLevel: settings.summaryLevel || DEFAULT_SUMMARY_LEVEL,
    });
    if (updated && driveSync && settings.googleDriveSyncEnabled !== false) {
      void driveSync.pushConversation(updated.id);
    }
    return updated;
  });
  handle('history:restoreOriginal', id => {
    if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
    const restored = historyStore.restoreOriginalSegments(id);
    if (!restored) throw new Error('No original script backup is available for this conversation.');
    if (driveSync && settings.googleDriveSyncEnabled !== false) {
      void driveSync.pushConversation(restored.id);
    }
    return restored;
  });
  handle('history:importAudio', async input => {
    if (!keys.gemini) throw new Error('Add your Gemini API key in Connection settings.');
    if (!input || !input.bytes) throw new Error('No audio file provided.');
    const raw = Buffer.isBuffer(input.bytes)
      ? input.bytes
      : input.bytes instanceof ArrayBuffer
        ? Buffer.from(input.bytes)
        : ArrayBuffer.isView(input.bytes)
          ? Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength)
          : Buffer.from(input.bytes);
    if (!raw.byteLength) throw new Error('Audio file is empty.');
    if (raw.byteLength > MAX_IMPORT_AUDIO_BYTES) {
      throw new Error('Audio file is too large (maximum 150 MB).');
    }

    const originalName = typeof input.originalName === 'string' ? path.basename(input.originalName).slice(0, 180) : 'imported-audio.wav';
    const mimeType = typeof input.mimeType === 'string' ? input.mimeType : 'audio/wav';
    const source = (input.source === 'auto' || Object.hasOwn(LANGUAGES, input.source)) ? input.source : settings.source;
    const target = Object.hasOwn(LANGUAGES, input.target) ? input.target : settings.target;
    const twoWay = isTwoWayPair(
      source,
      target,
      input.twoWay !== undefined ? Boolean(input.twoWay) : Boolean(settings.twoWay),
    );
    const durationSec = Number.isFinite(input.durationSec) && input.durationSec >= 0 ? input.durationSec : 0;
    const id = `conv-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;

    const chunks = Array.isArray(input.chunks) && input.chunks.length > 0
      ? input.chunks.map(c => {
        const b = Buffer.from(c?.bytes || 0);
        if (!b.byteLength || b.byteLength > MAX_INLINE_CHUNK_BYTES) {
          throw new Error('Audio chunk exceeds the 18 MB inline upload limit.');
        }
        return {
          bytes: b,
          startSec: Number.isFinite(c.startSec) ? c.startSec : 0,
          durationSec: Number.isFinite(c.durationSec) ? c.durationSec : 0,
          mimeType: typeof c.mimeType === 'string' ? c.mimeType : 'audio/wav',
        };
      })
      : null;

    const audioMeta = audioStore.saveBuffer(id, raw, {
      mimeType,
      originalName,
      durationSec,
      source: 'imported',
    });

    try {
      const model = settings.polishModel || settings.model || DEFAULT_POLISH_MODEL;
      const fallbackModels = [...new Set([settings.polishModel, settings.model, DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'].filter(Boolean))];
      const result = await transcribeAudioOffline({
        audioBytes: raw,
        mimeType: audioMeta.mimeType,
        chunks,
        source,
        target,
        twoWay,
        customVocabulary: settings.customVocabulary,
        model,
        fallbackModels,
        modelHealth: offlineModelHealth,
        key: keys.gemini,
        onProgress: progress => send({ type: 'refine-progress', id, ...progress }),
      });

      const now = new Date().toISOString();
      const maxSegEnd = result.segments.reduce((m, s) => Math.max(m, s.end || 0), 0);
      const authDuration = Number(audioMeta?.durationSec) || durationSec || 0;
      const nextDuration = authDuration > 0 ? authDuration : maxSegEnd;
      const baseTitle = originalName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 120) || 'Imported audio';
      const saved = historyStore.save({
        id,
        title: baseTitle,
        createdAt: now,
        endedAt: now,
        duration: nextDuration,
        source,
        target,
        twoWay,
        segments: result.segments,
        audio: audioMeta,
        audioRefined: true,
        audioRefinedAt: now,
        summary: { status: 'pending', level: settings.summaryLevel || DEFAULT_SUMMARY_LEVEL },
      });
      if (driveSync && settings.googleDriveSyncEnabled !== false) {
        void driveSync.pushConversation(saved.id);
      }
      return saved;
    } catch (error) {
      audioStore.remove(id);
      throw error;
    }
  });
  handle('history:summarize', async input => {
    const id = typeof input === 'string' ? input : input?.id;
    const requestedLevel = typeof input === 'object' && input !== null ? input.level : undefined;
    const force = typeof input === 'object' && input !== null && input.force === true;
    if (typeof id !== 'string' || !id) throw new Error('Invalid conversation ID.');
    const record = historyStore.get(id);
    if (!record) throw new Error('Conversation not found.');
    const level = normalizeSummaryLevel(requestedLevel || settings.summaryLevel || DEFAULT_SUMMARY_LEVEL);
    const cached = record.summary?.levels?.[level];
    if (!force && cached?.status === 'ready' && cached.overview) {
      return historyStore.updateSummary(id, { ...cached, level }) || {
        ...record,
        summary: { ...record.summary, ...cached, level, levels: { ...(record.summary?.levels || {}), [level]: cached } },
      };
    }
    try {
      const summary = await summarizeConversation({
        segments: record.segments,
        source: record.source,
        target: record.target,
        level,
        customVocabulary: settings.customVocabulary,
        model: settings.polishModel || settings.model || DEFAULT_POLISH_MODEL,
        fallbackModels: [...new Set([settings.polishModel, settings.model, DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'].filter(Boolean))],
        modelHealth: offlineModelHealth,
        key: keys.gemini,
      });
      const updated = historyStore.updateSummary(id, summary) || { ...record, summary };
      if (driveSync && settings.googleDriveSyncEnabled !== false) {
        void driveSync.pushConversation(id);
      }
      return updated;
    } catch (error) {
      const failedVariant = {
        level,
        status: 'failed',
        error: error.message || 'Could not generate summary.',
      };
      return historyStore.updateSummary(id, failedVariant) || { ...record, summary: failedVariant };
    }
  });
  handle('history:delete', id => {
    if (typeof id !== 'string' || !id) throw new Error('Invalid conversation ID.');
    const existing = historyStore.get(id);
    historyStore.remove(id);
    if (driveSync && existing) {
      void driveSync.queueDelete(id, existing.cloud);
    }
    return historyStore.list();
  });

  handle('drive:status', () => driveSync.getStatus());
  handle('drive:signIn', async input => {
    const clientId = typeof input?.clientId === 'string' && input.clientId.trim()
      ? input.clientId.trim()
      : settings.googleDriveClientId;
    const clientSecret = typeof input?.clientSecret === 'string' && input.clientSecret.trim()
      ? input.clientSecret.trim()
      : googleClientSecret;
    if (!clientId) throw new Error('Enter your Google OAuth Client ID first.');
    settings.googleDriveClientId = clientId;
    if (clientSecret) googleClientSecret = clientSecret;
    persistSettings();
    const tokens = await runDesktopGoogleOAuth({ clientId, clientSecret });
    const status = await driveSync.connectWithTokens(tokens);
    try {
      await driveSync.syncNow();
    } catch { /* status carries error */ }
    return { ...status, ...driveSync.getStatus() };
  });
  handle('drive:signOut', () => driveSync.disconnect());
  handle('drive:sync', () => driveSync.syncNow());
  handle('drive:downloadAudio', async id => {
    if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
    await driveSync.ensureLocalAudio(id);
    const record = historyStore.get(id);
    const resolved = audioStore.resolveFile(id, record?.audio);
    if (!resolved) throw new Error('Audio download completed but local file could not be opened.');
    return {
      url: `app://polyglot/recordings/${encodeURIComponent(id)}`,
      availableInCloud: false,
      mimeType: resolved.mimeType,
      ext: resolved.ext,
      sizeBytes: resolved.sizeBytes,
      durationSec: record?.audio?.durationSec || record?.duration || 0,
      source: record?.audio?.source || 'recorded',
      originalName: record?.audio?.originalName || '',
    };
  });
}

function serveAudioRequest(request, id) {
  const record = historyStore.get(id);
  const resolved = audioStore.resolveFile(id, record?.audio);
  if (!resolved) return new Response('Not found', { status: 404 });
  const total = resolved.sizeBytes;
  const baseHeaders = {
    'Content-Type': resolved.mimeType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers: { ...baseHeaders, 'Content-Length': String(total) } });
  }
  const rangeHeader = request.headers.get('range');
  if (rangeHeader) {
    const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
    if (!match) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
    }
    let start = match[1] ? Number(match[1]) : NaN;
    let end = match[2] ? Number(match[2]) : NaN;
    if (Number.isNaN(start) && Number.isNaN(end)) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
    }
    if (Number.isNaN(start)) {
      const suffix = Math.min(end, total);
      start = total - suffix;
      end = total - 1;
    } else if (Number.isNaN(end) || end >= total) {
      end = total - 1;
    }
    if (start < 0 || start >= total || start > end) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
    }
    const stream = Readable.toWeb(fs.createReadStream(resolved.filePath, { start, end }));
    return new Response(stream, {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(end - start + 1),
      },
    });
  }
  const stream = Readable.toWeb(fs.createReadStream(resolved.filePath));
  return new Response(stream, {
    status: 200,
    headers: { ...baseHeaders, 'Content-Length': String(total) },
  });
}

app.whenReady().then(() => {
  const userDataDir = app.getPath('userData');
  audioStore = new AudioStore(path.join(userDataDir, 'recordings'));
  audioStore.cleanupStaleTemps();
  historyStore = new HistoryStore(path.join(userDataDir, 'history.json'), 100, {
    onRemove: id => audioStore.remove(id),
  });
  readSettings();
  driveSync = new DriveSyncManager({
    historyStore,
    audioStore,
    loadAuth: () => driveAuthCache,
    saveAuth: auth => {
      driveAuthCache = auth;
      try { persistSettings(); } catch {}
    },
    clearAuth: () => {
      driveAuthCache = null;
      try { persistSettings(); } catch {}
    },
    loadSyncState: readDriveSyncState,
    saveSyncState: writeDriveSyncState,
    getClientConfig: () => ({
      clientId: settings.googleDriveClientId,
      clientSecret: googleClientSecret,
      syncEnabled: settings.googleDriveSyncEnabled !== false,
    }),
    emit: send,
  });
  retryQueue = makeRetryQueue();
  protocol.handle('app', request => {
    const url = new URL(request.url);
    if (url.hostname !== 'polyglot') return new Response('Not found', { status: 404 });
    const name = url.pathname.slice(1);
    const recMatch = name.match(/^recordings\/(conv-[a-z0-9-]{1,64})$/i);
    if (recMatch) {
      return serveAudioRequest(request, recMatch[1]);
    }
    const allowed = ['index.html', 'styles.css', 'renderer.js', 'audio-dsp.js', 'audio-worklet.js', 'mark.svg'];
    if (!allowed.includes(name)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(path.join(__dirname, 'ui', name)).href);
  });
  window = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: '#f7f8f5',
    title: 'Polyglot Live',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'ui', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
  });
  window.setMenu(null);
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(contents.id === window.webContents.id && contents.getURL() === uiURL && permission === 'media' && details.mediaTypes?.every(type => type === 'audio'));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission) => contents?.id === window.webContents.id && contents.getURL() === uiURL && permission === 'media');
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { if (url !== uiURL) event.preventDefault(); });
  registerIPC();
  window.loadURL(uiURL);
  window.webContents.once('did-finish-load', () => {
    void driveSync.ensureHydrated().then(() => {
      driveSync.emitStatus();
      if (driveSync.isConnected() && settings.googleDriveSyncEnabled !== false) {
        void driveSync.syncNow().catch(() => {});
      }
    });
  });
  window.on('closed', () => { speech?.dispose(); retryQueue?.dispose(); window = null; });
});
app.on('before-quit', () => {
  sessionRecorder?.discard();
  sessionRecorder = null;
  if (lastFinalizedAudio?.filePath) {
    try { fs.unlinkSync(lastFinalizedAudio.filePath); } catch {}
    lastFinalizedAudio = null;
  }
});
app.on('window-all-closed', () => app.quit());
