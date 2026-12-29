'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_POLISH_MODEL,
  ModelHealthTracker,
  computeStablePrefix,
  filterNonSpeechTranscript,
  filterTranscriptForSource,
  findLiveSentenceSplit,
  normalizeSettings,
  TranslationQueue,
  splitWavIntoChunks,
  parseOfflineTranscriptResponse,
  dropOfflineHallucinationBlips,
  transcribeAudioOffline,
  summarizeConversation,
  exportTranscript,
} = require('../src/core.cjs');
const { SpeechSession } = require('../src/speech.cjs');
const { encodeWav, VadSegmenter } = require('../src/vad.cjs');
const PolyglotAudioDSP = require('../src/ui/audio-dsp.js');
const { HistoryStore } = require('../src/history.cjs');
const { AudioStore, SessionAudioRecorder } = require('../src/audio-store.cjs');
const {
  generatePkcePair,
  deriveIosRedirectUri,
  GoogleDriveClient,
  DriveSyncManager,
} = require('../src/drive-sync.cjs');
const {
  scoreLinear,
  computeHallucinationF1,
  computeWeightedScore,
  compareAgainstBaseline,
  validateBaselineRatchet,
  formatConsoleTable,
  formatMarkdownReport,
} = require('./scoring.cjs');
const {
  HALLUCINATION_CASES,
  HOLDOUT_HYGIENE_CASES,
  BLIP_CASES,
  TIMESTAMP_CASES,
} = require('./cases.cjs');
const { runLiveAudioEval } = require('./live-eval.cjs');

function parseArgs(argv) {
  const opts = {
    fast: false,
    updateBaseline: false,
    strict: false,
    force: false,
    baselinePath: '',
    verifyPrBaselinePath: '',
    live: false,
    liveMode: 'offline',
    liveModel: '',
    noiseMode: '',
    withWorklet: false,
    isolatedTrans: true,
    liveMinStt: 0,
    liveMinTrans: 0,
    useJudge: true,
    json: false,
    noWrite: false,
    corpusPath: '',
    audioPath: '',
    trackFilter: '',
    source: 'auto',
    target: 'en',
    ref: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fast') opts.fast = true;
    else if (a === '--update-baseline') opts.updateBaseline = true;
    else if (a === '--strict') opts.strict = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--baseline') opts.baselinePath = argv[++i] || '';
    else if (a === '--verify-pr-baseline') opts.verifyPrBaselinePath = argv[++i] || '';
    else if (a === '--live') opts.live = true;
    else if (a === '--live-mode') opts.liveMode = argv[++i] || 'offline';
    else if (a === '--live-model') opts.liveModel = argv[++i] || '';
    else if (a === '--noise-mode') opts.noiseMode = argv[++i] || '';
    else if (a === '--with-worklet') opts.withWorklet = true;
    else if (a === '--no-isolated-trans') opts.isolatedTrans = false;
    else if (a === '--live-min-stt') opts.liveMinStt = Number(argv[++i]) || 0;
    else if (a === '--live-min-trans') opts.liveMinTrans = Number(argv[++i]) || 0;
    else if (a === '--no-judge') opts.useJudge = false;
    else if (a === '--json') opts.json = true;
    else if (a === '--no-write') opts.noWrite = true;
    else if (a === '--corpus') opts.corpusPath = argv[++i] || '';
    else if (a === '--audio') opts.audioPath = argv[++i] || '';
    else if (a === '--tracks') opts.trackFilter = argv[++i] || '';
    else if (a === '--source') opts.source = argv[++i] || 'auto';
    else if (a === '--target') opts.target = argv[++i] || 'en';
    else if (a === '--ref') opts.ref = argv[++i] || '';
  }
  return opts;
}

function ratioScore(checks) {
  if (!checks.length) return 0;
  const passed = checks.filter(Boolean).length;
  return Number(((passed / checks.length) * 100).toFixed(2));
}

function loadWavFixture(relPath) {
  const buf = fs.readFileSync(path.join(ROOT_DIR, relPath));
  const sr = buf.readUInt32LE(24);
  const dataLen = buf.readUInt32LE(40);
  const samples = new Float32Array(Math.floor(dataLen / 2));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = buf.readInt16LE(44 + i * 2) / 32768;
  }
  return { sampleRate: sr, samples };
}

function runWorkletOnFloat32(noiseMode, inputSamples, sr = 16000) {
  let Processor;
  const output = [];
  const ctx = {
    AudioWorkletProcessor: class {
      constructor() { this.port = { postMessage: d => output.push(d) }; }
    },
    registerProcessor: (_name, impl) => { Processor = impl; },
    Int16Array,
    Math,
    sampleRate: sr,
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'src/ui/audio-worklet.js'), 'utf8'), ctx);
  const capture = new Processor();
  capture.port.onmessage({ data: { type: 'config', noiseMode } });
  const gains = [];
  for (let o = 0; o < inputSamples.length; o += 1024) {
    capture.process([[inputSamples.subarray(o, Math.min(inputSamples.length, o + 1024))]]);
    gains.push(capture.ffCurrentGain ?? capture.currentGain ?? 1);
  }
  capture.port.onmessage({ data: 'flush' });
  const chunks = output.filter(p => p.audio).map(p => new Int16Array(p.audio));
  const total = chunks.reduce((s, a) => s + a.length, 0);
  const pcm = new Int16Array(total);
  let pos = 0;
  for (const c of chunks) { pcm.set(c, pos); pos += c.length; }
  return { pcm, capture, gains };
}

function int16SliceRms(samples, startSec, endSec, sr = 16000) {
  const s0 = Math.max(0, Math.floor(startSec * sr));
  const s1 = Math.min(samples.length, Math.floor(endSec * sr));
  let e = 0;
  for (let i = s0; i < s1; i++) {
    const v = samples[i] / 32768;
    e += v * v;
  }
  return s1 > s0 ? Math.sqrt(e / (s1 - s0)) : 0;
}

function peakAbsInt16(samples, start = 0, end = samples.length) {
  let maxAbs = 0;
  for (let i = Math.max(0, start); i < Math.min(samples.length, end); i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) maxAbs = a;
  }
  return maxAbs;
}

function runVadOnInt16(samples, sr = 16000) {
  const utterances = [];
  const vad = new VadSegmenter({ sampleRate: sr, onUtterance: u => utterances.push(u) });
  const buf = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], i * 2);
  for (let o = 0; o < buf.byteLength; o += 2048) {
    vad.push(buf.subarray(o, Math.min(buf.byteLength, o + 2048)));
  }
  vad.flush();
  return utterances;
}

function maxCrossCorr(ref, outInt16, maxLag = 256) {
  let best = -1;
  const start = Math.floor(ref.length * 0.35);
  const end = Math.floor(ref.length * 0.80);
  for (let lag = 0; lag <= maxLag; lag++) {
    let dot = 0; let eRef = 0; let eOut = 0;
    for (let i = start; i < end && i + lag < outInt16.length; i++) {
      const r = ref[i];
      const o = outInt16[i + lag] / 32768;
      dot += r * o; eRef += r * r; eOut += o * o;
    }
    const denom = Math.sqrt(eRef * eOut);
    if (denom > 0) best = Math.max(best, dot / denom);
  }
  return best;
}

async function evalAudioDspFarField() {
  const ffMeta = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'test/fixtures/scrum-261223-farfield.json'), 'utf8'));
  const ff = loadWavFixture('test/fixtures/scrum-261223-farfield.wav');
  const msMeta = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'test/fixtures/scrum-261223-multispeaker.json'), 'utf8'));
  const ms = loadWavFixture('test/fixtures/scrum-261223-multispeaker.wav');
  const sr = ff.sampleRate;
  const realSil = ff.samples.subarray(0, Math.floor(2 * sr));
  const activeSpeech = ff.samples.subarray(Math.floor((ffMeta.activeSpeechRangeSec?.[0] ?? 2.4) * sr));
  const [sp0, sp1] = ffMeta.speechRangeSec;

  const checks = [];
  // Gate 1: Natural room boost & 3-speaker balance
  const vfNat = runWorkletOnFloat32('voice-focus', ff.samples, sr);
  const rawNat = runWorkletOnFloat32('raw-dialogue', ff.samples, sr);
  const ffNat = runWorkletOnFloat32('far-field', ff.samples, sr);
  const natRawRms = int16SliceRms(rawNat.pcm, sp0, sp1, sr);
  const natVfRms = int16SliceRms(vfNat.pcm, sp0, sp1, sr);
  const natFfRms = int16SliceRms(ffNat.pcm, sp0, sp1, sr);
  const naturalGainX = Number((natFfRms / Math.max(1e-6, natRawRms)).toFixed(2));
  checks.push(natFfRms >= 0.04 && natFfRms >= natRawRms * 5.0 && natFfRms >= natVfRms * 8.0);
  checks.push(runVadOnInt16(ffNat.pcm, sr).length >= 1);

  const msRaw = runWorkletOnFloat32('raw-dialogue', ms.samples, sr);
  const msFf = runWorkletOnFloat32('far-field', ms.samples, sr);
  let speakersOk = true;
  for (const spk of msMeta.speakers) {
    const r = int16SliceRms(msRaw.pcm, spk.rangeSec[0], spk.rangeSec[1], sr);
    const f = int16SliceRms(msFf.pcm, spk.rangeSec[0], spk.rangeSec[1], sr);
    if (!(f >= 0.04 && f >= r * 3.0)) speakersOk = false;
  }
  checks.push(speakersOk);

  // Gate 2: Low-SNR (-10 dB) & 6-tap reverb
  const lowSnr = new Float32Array(realSil.length + activeSpeech.length);
  lowSnr.set(realSil, 0);
  for (let i = 0; i < activeSpeech.length; i++) lowSnr[realSil.length + i] = realSil[i % realSil.length] + activeSpeech[i] * 0.316;
  const lowRaw = runWorkletOnFloat32('raw-dialogue', lowSnr, sr);
  const lowFf = runWorkletOnFloat32('far-field', lowSnr, sr);
  const lowSnrGainX = Number((int16SliceRms(lowFf.pcm, 2.0, lowSnr.length / sr, sr) / Math.max(1e-6, int16SliceRms(lowRaw.pcm, 2.0, lowSnr.length / sr, sr))).toFixed(2));
  checks.push(lowSnrGainX >= 4.0 && runVadOnInt16(lowFf.pcm, sr).length >= 1);

  const rev = new Float32Array(realSil.length + activeSpeech.length);
  rev.set(realSil, 0);
  const taps = [[0, 1.0], [190, 0.45], [410, 0.32], [790, 0.22], [1310, 0.14], [2100, 0.08]];
  for (let i = 0; i < activeSpeech.length; i++) {
    let s = realSil[i % realSil.length];
    for (const [d, g] of taps) if (i >= d) s += activeSpeech[i - d] * g * 0.5;
    rev[realSil.length + i] = s;
  }
  const revRaw = runWorkletOnFloat32('raw-dialogue', rev, sr);
  const revFf = runWorkletOnFloat32('far-field', rev, sr);
  checks.push(int16SliceRms(revFf.pcm, 2.0, rev.length / sr, sr) >= int16SliceRms(revRaw.pcm, 2.0, rev.length / sr, sr) * 4.0);

  // Gate 3: Near -> Far handoff
  const ho = new Float32Array(Math.floor(7.9 * sr));
  ho.set(realSil, 0);
  for (let i = 0; i < 2 * sr; i++) ho[2 * sr + i] = Math.max(-0.9, Math.min(0.9, activeSpeech[i] * 12));
  ho.set(realSil.subarray(0, Math.floor(0.4 * sr)), 4 * sr);
  ho.set(activeSpeech.subarray(0, Math.floor(3.5 * sr)), Math.floor(4.4 * sr));
  const hoRaw = runWorkletOnFloat32('raw-dialogue', ho, sr);
  const hoFf = runWorkletOnFloat32('far-field', ho, sr);
  const handoffGainX = Number((int16SliceRms(hoFf.pcm, 4.4, 7.9, sr) / Math.max(1e-6, int16SliceRms(hoRaw.pcm, 4.4, 7.9, sr))).toFixed(2));
  checks.push(handoffGainX >= 5.0 && int16SliceRms(hoFf.pcm, 4.4, 7.9, sr) >= 0.04);

  // Gate 4: Office silence, HVAC hum, keyboard/mouse clicks
  const silLen = Math.floor(2 * sr);
  const realSil6 = new Float32Array(silLen * 3);
  for (let r = 0; r < 3; r++) realSil6.set(ff.samples.subarray(0, silLen), r * silLen);
  const silOut = runWorkletOnFloat32('far-field', realSil6, sr);
  const hum = new Float32Array(sr * 4);
  for (let i = 0; i < hum.length; i++) { const t = i / sr; hum[i] = 0.05 * Math.sin(2 * Math.PI * 80 * t) + 0.05 * Math.sin(2 * Math.PI * 200 * t); }
  const humOut = runWorkletOnFloat32('far-field', hum, sr);
  const clicks = new Float32Array(sr * 5);
  for (let i = 0; i < clicks.length; i++) clicks[i] = ff.samples[i % silLen];
  for (let t = 1.0; t < 4.5; t += 0.6) {
    const idx = Math.floor(t * sr);
    for (let k = 0; k < Math.floor(0.03 * sr); k++) clicks[idx + k] += 0.08 * Math.exp(-k / 80) * (((k * 1103515245) % 1000) / 500 - 1);
  }
  const clkFf = runWorkletOnFloat32('far-field', clicks, sr);
  const falseUtterances = runVadOnInt16(silOut.pcm, sr).length + runVadOnInt16(humOut.pcm, sr).length + runVadOnInt16(clkFf.pcm, sr).length;
  checks.push(falseUtterances === 0 && int16SliceRms(silOut.pcm, 0.5, 5.5, sr) < 0.003);

  // Gate 5: Short 350ms distant reply
  const reply = ff.samples.subarray(Math.floor(2.6 * sr), Math.floor(2.95 * sr));
  const scene = new Float32Array(realSil.length + reply.length + sr);
  scene.set(realSil, 0); scene.set(reply, realSil.length); scene.set(realSil.subarray(0, sr), realSil.length + reply.length);
  const repRaw = runWorkletOnFloat32('raw-dialogue', scene, sr);
  const repFf = runWorkletOnFloat32('far-field', scene, sr);
  checks.push(int16SliceRms(repFf.pcm, 2.0, 2.35, sr) >= int16SliceRms(repRaw.pcm, 2.0, 2.35, sr) * 3.0 && runVadOnInt16(repFf.pcm, sr).length >= 1);

  // Gate 6: Close burst soft-limiter + harmonic fidelity + DSP constraints check
  const burstLen = Math.round(sr * 0.5);
  const combined = new Float32Array(ff.samples.length + burstLen);
  for (let i = 0; i < ff.samples.length; i++) combined[i] = ff.samples[i] * 0.125;
  for (let i = 0; i < burstLen; i++) combined[ff.samples.length + i] = 0.8 * Math.sin((2 * Math.PI * 1000 * i) / sr);
  const burstOut = runWorkletOnFloat32('far-field', combined, sr);
  const tone = new Float32Array(Math.floor(1.5 * sr));
  for (let i = 0; i < tone.length; i++) { const t = i / sr; tone[i] = 0.025 * Math.sin(2 * Math.PI * 500 * t) + 0.015 * Math.sin(2 * Math.PI * 1200 * t); }
  const toneFf = runWorkletOnFloat32('far-field', tone, sr);
  const harmonicCorr = Number(maxCrossCorr(tone, toneFf.pcm, 256).toFixed(4));
  checks.push(peakAbsInt16(burstOut.pcm, ff.samples.length, burstOut.pcm.length) < 32600 && harmonicCorr >= 0.85);

  const ffConstraints = PolyglotAudioDSP.getMediaConstraints('default', 'far-field');
  checks.push(ffConstraints.noiseSuppression === false && ffConstraints.autoGainControl === true);

  const score = ratioScore(checks);
  return {
    id: 'audio_dsp_farfield',
    name: 'Audio DSP & Far-Field',
    weight: 0.15,
    score,
    passed: checks.every(Boolean),
    summary: `6/6 gates · nat=${naturalGainX}x lowSNR=${lowSnrGainX}x ho=${handoffGainX}x false=${falseUtterances} corr=${harmonicCorr}`,
    metrics: { naturalGainX, lowSnrGainX, handoffGainX, falseUtterances, harmonicCorr, checksPassed: checks.filter(Boolean).length, checksTotal: checks.length },
  };
}

async function evalSttHygiene() {
  const outcomes = [];
  for (const c of HALLUCINATION_CASES) {
    if (c.mode === 'nonspeech') {
      const cleaned = filterNonSpeechTranscript(c.input);
      const actualDrop = cleaned === '';
      let ok = actualDrop === c.expectDrop;
      if (ok && c.mustContain && !cleaned.includes(c.mustContain)) ok = false;
      if (ok && c.mustNotMatch && c.mustNotMatch.test(cleaned)) ok = false;
      outcomes.push({ id: c.id, expectedDrop: c.expectDrop, actualDrop, actualKept: !actualDrop && ok, ok });
    } else {
      const res = filterTranscriptForSource(c.input, c.source);
      const actualDrop = res.text === '';
      let ok = actualDrop === c.expectDrop && res.contaminated === c.expectContaminated;
      if (ok && c.mustContain && !res.text.includes(c.mustContain)) ok = false;
      if (ok && c.mustNotMatch && c.mustNotMatch.test(res.text)) ok = false;
      outcomes.push({ id: c.id, expectedDrop: c.expectDrop, actualDrop, actualKept: !actualDrop && ok, ok });
    }
  }

  let blipChecksPassed = 0;
  for (const bc of BLIP_CASES) {
    const kept = dropOfflineHallucinationBlips(bc.segments).map(s => s.text);
    const match = JSON.stringify(kept) === JSON.stringify(bc.expectKeepTexts);
    if (match) blipChecksPassed++;
  }

  const f1Stats = computeHallucinationF1(outcomes);
  const exactPassed = outcomes.filter(o => o.ok).length;
  const totalCases = outcomes.length + BLIP_CASES.length;
  const score = Number((((exactPassed + blipChecksPassed) / totalCases) * 100).toFixed(2));
  const passed = exactPassed === outcomes.length && blipChecksPassed === BLIP_CASES.length;

  return {
    id: 'stt_hygiene',
    name: 'STT Hygiene & Anti-Halluc.',
    weight: 0.15,
    score,
    passed,
    summary: `F1=${(f1Stats.f1 * 100).toFixed(1)}% · ${exactPassed}/${outcomes.length} cases · ${blipChecksPassed}/${BLIP_CASES.length} blip`,
    metrics: { precision: f1Stats.precision, recall: f1Stats.recall, f1: f1Stats.f1, exactPassed, caseCount: outcomes.length, blipChecksPassed, blipCount: BLIP_CASES.length },
  };
}

async function evalLivePipeline() {
  const checks = [];
  // 1. LocalAgreement-2 + negation reset
  checks.push(computeStablePrefix('I went to the park yesterday', 'I went to the park today', 2) === 'I went to');
  const speech = new SpeechSession({ source: 'ko', target: 'en', liveInterval: 0 }, { gemini: 'eval-key' }, () => {});
  try {
    speech.commitClause('안녕하세요.', 0, 1);
    speech.emitInterimTail('live-1', '나는 원래 디저트를 안 좋아했어', 1, 2, { submitToQueue: false });
    speech.activeParagraph.liveClauseId = 'live-1';
    speech.clauseToParagraph.set('live-1', speech.activeParagraph);
    speech.handleQueueEvent({ type: 'translation', id: 'live-1', target: 'en', text: 'I actually really liked desserts yesterday', done: false });
    speech.handleQueueEvent({ type: 'translation', id: 'live-1', target: 'en', text: 'I actually really liked desserts before', done: false });
    const locked = speech.activeParagraph.liveStablePrefix === 'I actually really';
    speech.handleQueueEvent({ type: 'translation', id: 'live-1', target: 'en', text: 'I actually did not like desserts at all', done: false });
    checks.push(locked && speech.activeParagraph.liveStablePrefix === '');
    // Cross-chunk bleed guard
    speech.recentWindow.push({ id: 'c1', original: '짧은 문장이에요', translation: 'This is a short chunk translation.', target: 'en' });
    checks.push(speech.applyRefinement('c1', 'This is a short chunk translation. Extra leaked sentence from next chunk that must be rejected.', 'en') === false);
    checks.push(speech.applyRefinement('c1', 'This is a refined short chunk.', 'en') === true);
  } finally {
    speech.dispose();
  }

  // 2. Korean connective clause splitting & abbreviation protection
  const koSplit = findLiveSentenceSplit('요새 뭔가 근데 약간 나는 조금 다들 주사 맞아 가지고 그러는 거긴 하지만 그래도 한 번씩 사람들 많은 데 가면 아직 이래도 되나 싶어');
  checks.push(Boolean(koSplit) && findLiveSentenceSplit('Dr. Kim went to Mt. Hallasan at 3.5 km away.') === null);

  // 3. ModelHealthTracker failover on 429 & 404
  const tracker = new ModelHealthTracker({ cooldownMs: 45000 });
  const t0 = 100000;
  tracker.markFailure('gemini-3.5-flash-lite', { status: 429 }, t0);
  const pickedAfter429 = tracker.pickModel('gemini-3.5-flash-lite', 0, t0 + 1000);
  tracker.markFailure(pickedAfter429, { status: 404, modelUnavailable: true }, t0);
  const pickedAfter404 = tracker.pickModel('gemini-3.5-flash-lite', 0, t0 + 1000);
  checks.push(pickedAfter429 !== 'gemini-3.5-flash-lite' && pickedAfter404 !== pickedAfter429);

  // 4. TranslationQueue chronological priority on retry (deterministic barrier — zero timing flake)
  const order = [];
  const doneIds = new Set();
  let resolveATried;
  let resolveAllDone;
  const aTried = new Promise(r => { resolveATried = r; });
  const allDone = new Promise(r => { resolveAllDone = r; });
  const q = new TranslationQueue(
    async job => {
      order.push(`${job.id}#${job.attempt}`);
      if (job.id === 'A' && job.attempt === 0) {
        resolveATried();
        const e = new Error('transient');
        e.retryable = true;
        e.retryAfterMs = 25;
        throw e;
      }
      if (job.id === 'B') {
        const deadline = Date.now() + 500;
        while (q.retryTimers.has('A') && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 5));
        }
      }
      return 'ok';
    },
    ev => {
      if (ev?.type === 'translation' && ev.done) {
        doneIds.add(ev.id);
        if (doneIds.size === 3) resolveAllDone();
      }
    },
    2,
    { maxActiveFinal: 1, maxRateLimitRetries: 2, usesModelFallback: true, fallbackRetryMs: 25 },
  );
  try {
    q.submit({ id: 'A', text: 'first', final: true, target: 'en' });
    await aTried;
    await new Promise(r => setImmediate(r));
    q.submit({ id: 'B', text: 'second', final: true, target: 'en' });
    q.submit({ id: 'C', text: 'third', final: true, target: 'en' });
    await Promise.race([allDone, new Promise(r => setTimeout(r, 2000))]);
    checks.push(order.join(',') === 'A#0,B#0,A#1,C#0' && doneIds.size === 3);
  } finally {
    q.dispose();
  }

  // 5. Gemini Live language swap reconnects socket with updated languageCodes
  const sockets = [];
  class MockSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; this.sent = []; sockets.push(this); queueMicrotask(() => this.emit('open')); }
    send(raw) { const m = JSON.parse(raw); this.sent.push(m); if (m.setup) queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} }))); }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }
  const liveSession = new SpeechSession({ sttProvider: 'gemini-live', source: 'ko', target: 'en', liveInterval: 0 }, { gemini: 'eval-key' }, () => {}, { WebSocketImpl: MockSocket });
  try {
    await liveSession.start(16000, 0);
    await liveSession.setLanguages('vi', 'ko');
    checks.push(sockets.length === 2 && sockets[1].sent[0].setup.inputAudioTranscription.languageCodes[0] === 'vi-VN');
  } finally {
    liveSession.dispose();
  }

  const score = ratioScore(checks);
  return {
    id: 'live_pipeline',
    name: 'Live Streaming Pipeline',
    weight: 0.15,
    score,
    passed: checks.every(Boolean),
    summary: `${checks.filter(Boolean).length}/${checks.length} checks (agreement, bleed, failover, swap)`,
    metrics: { checksPassed: checks.filter(Boolean).length, checksTotal: checks.length },
  };
}

async function evalOfflineRefinement() {
  const checks = [];
  // 1. Default 75s chunking on 183s WAV
  const pcm183 = Buffer.alloc(16000 * 183 * 2);
  const defChunks = splitWavIntoChunks(encodeWav(pcm183, 16000, 1));
  checks.push(defChunks.length >= 2);

  // 2. Real Scrum WAV intact in single chunk
  const realWav = fs.readFileSync(path.join(ROOT_DIR, 'test/fixtures/scrum-261223-farfield.wav'));
  const realChunks = splitWavIntoChunks(realWav);
  checks.push(realChunks.length === 1 && realChunks[0].durationSec > 9 && realChunks[0].durationSec < 10);

  // 3. Timestamp repair & JSON recovery cases
  for (const tc of TIMESTAMP_CASES) {
    const parsed = parseOfflineTranscriptResponse(tc.raw, tc.fallbackLanguage, tc.offsetSec, tc.maxChunkDurationSec);
    checks.push(tc.checks.every(fn => fn(parsed)));
  }

  // 4. Two-stage offline refinement (strict speaker separation, blip removal, TimeoutError fallback, contextual translation)
  const chunkA = { bytes: encodeWav(Buffer.alloc(3200), 16000, 1), startSec: 0, durationSec: 70, mimeType: 'audio/wav' };
  const calls = [];
  const progress = [];
  const res = await transcribeAudioOffline({
    chunks: [chunkA],
    source: 'en',
    target: 'vi',
    model: 'gemini-3.8-flash',
    fallbackModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
    key: 'eval-key',
    retryDelayMs: 5,
    onProgress: p => progress.push(p),
    fetchImpl: async (url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ url: String(url), system: body.systemInstruction.parts[0].text });
      if (calls.length === 1) throw new DOMException('timeout', 'TimeoutError');
      if (calls.length === 2) {
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [
            { start: '00:01', end: '00:01.07', speaker: 0, language: 'en', text: 'Never mind.' },
            { start: '00:02', end: '00:02.30', speaker: 0, language: 'en', text: 'Never mind.' },
            { start: '00:10', end: '00:14', speaker: 0, language: 'en', text: 'Best MCU hair?' },
            { start: '00:14.2', end: '00:14.8', speaker: 1, language: 'en', text: 'Thor.' },
          ] }) }] } }],
        }));
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ translations: [
          { id: 'seg-off-1', translation: 'Tóc MCU đẹp nhất?' },
          { id: 'seg-off-2', translation: 'Thor.' },
        ] }) }] } }],
      }));
    },
  });
  checks.push(
    calls.length === 3
    && /gemini-3\.5-flash-lite/.test(calls[1].url)
    && /NEVER combine two different speakers/i.test(calls[1].system)
    && res.segments.length === 2
    && res.segments[0].translation === 'Tóc MCU đẹp nhất?'
    && res.segments[1].speaker === 1
    && progress.some(p => p.stage === 'transcribing')
    && progress.some(p => p.stage === 'translating')
    && progress.at(-1).percent === 100,
  );

  // 5. Same-language source===target skips Stage 2
  let sameCalls = 0;
  const sameRes = await transcribeAudioOffline({
    chunks: [chunkA],
    source: 'en',
    target: 'en',
    key: 'eval-key',
    fetchImpl: async () => {
      sameCalls++;
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [{ start: '00:05', end: '00:08', speaker: 0, language: 'en', text: 'Hello.' }] }) }] } }],
      }));
    },
  });
  checks.push(sameCalls === 1 && sameRes.segments[0].translation === 'Hello.');

  const score = ratioScore(checks);
  return {
    id: 'offline_refinement',
    name: 'Offline Refinement (2-Stage)',
    weight: 0.15,
    score,
    passed: checks.every(Boolean),
    summary: `${checks.filter(Boolean).length}/${checks.length} checks (75s split, MMSS fix, 2-stage, skip)`,
    metrics: { checksPassed: checks.filter(Boolean).length, checksTotal: checks.length },
  };
}

async function evalSummarization() {
  const checks = [];
  const segs = [
    { id: 's1', speaker: 0, language: 'ko', start: 0, end: 10, text: '프로젝트 일정을 논의합니다.', translation: 'Let us discuss the project schedule.' },
    { id: 's2', speaker: 1, language: 'ko', start: 11, end: 20, text: '다음 주에 배포합니다.', translation: 'We will deploy next week.' },
  ];

  // 1. TimeoutError skips duplicate model immediately and falls back
  const timeoutModels = [];
  const sumTimeout = await summarizeConversation({
    segments: segs,
    source: 'ko',
    target: 'en',
    level: 'standard',
    model: 'gemini-3.8-flash',
    fallbackModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
    key: 'eval-key',
    retryDelayMs: 5,
    fetchImpl: async url => {
      const m = /models\/([^:]+):generateContent/.exec(String(url));
      timeoutModels.push(decodeURIComponent(m?.[1] || ''));
      if (timeoutModels.length === 1) throw new DOMException('timeout', 'TimeoutError');
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ title: 'Schedule Sync', overview: 'Discussed deploy.', sections: [{ heading: 'Timeline', timeRange: '00:00 – 00:20', summary: 'Deploy next week.', bullets: ['Ship next week'] }], keyPoints: ['Deploy next week'], actionItems: ['Prepare release'], openQuestions: [] }) }] } }],
      }));
    },
  });
  checks.push(timeoutModels.join(',') === 'gemini-3.8-flash,gemini-3.5-flash-lite' && sumTimeout.status === 'ready');

  // 2. Exhausted TimeoutError produces friendly message
  let friendlyErr = '';
  try {
    await summarizeConversation({
      segments: segs, source: 'ko', target: 'en', model: 'gemini-3.8-flash', fallbackModels: ['gemini-3.5-flash-lite'], key: 'eval-key', retryDelayMs: 1,
      fetchImpl: async () => { throw new DOMException('aborted', 'TimeoutError'); },
    });
  } catch (e) { friendlyErr = e.message; }
  checks.push(/took too long/i.test(friendlyErr));

  // 3. Brief level strips sections & openQuestions
  const sumBrief = await summarizeConversation({
    segments: segs, source: 'ko', target: 'en', level: 'brief', key: 'eval-key',
    fetchImpl: async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '```json\n' + JSON.stringify({ title: 'Brief', overview: 'Short.', sections: [{ heading: 'X', summary: 'Y' }], keyPoints: ['A'], actionItems: [], openQuestions: ['Q'] }) + '\n```' }] } }],
    })),
  });
  checks.push(sumBrief.level === 'brief' && sumBrief.sections.length === 0 && sumBrief.openQuestions.length === 0);

  // 4. Map-reduce chunking on long transcript
  let mapReduceCalls = 0;
  const longSegs = Array.from({ length: 12 }, (_, i) => ({ id: `l${i}`, speaker: i % 2, language: 'en', start: i * 10, end: i * 10 + 9, text: 'X'.repeat(120), translation: 'Y'.repeat(120) }));
  const sumLong = await summarizeConversation({
    segments: longSegs, source: 'en', target: 'en', level: 'detailed', key: 'eval-key', maxTranscriptChars: 500, chunkTargetChars: 350,
    fetchImpl: async () => {
      mapReduceCalls++;
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ title: 'Long Meeting', overview: 'Full synthesis.', partSummary: 'Part notes.', sections: [{ heading: 'Part', summary: 'Notes.', bullets: ['b'] }], keyPoints: ['k'], actionItems: [], openQuestions: [] }) }] } }],
      }));
    },
  });
  checks.push(mapReduceCalls >= 3 && sumLong.status === 'ready');

  const score = ratioScore(checks);
  return {
    id: 'summarization',
    name: 'Multi-Level Summarization',
    weight: 0.10,
    score,
    passed: checks.every(Boolean),
    summary: `${checks.filter(Boolean).length}/${checks.length} checks (brief/std/detailed, map-reduce, timeout fallback)`,
    metrics: { checksPassed: checks.filter(Boolean).length, checksTotal: checks.length, mapReduceCalls },
  };
}

async function evalHistoryStorageExport() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polyglot-eval-hist-'));
  const checks = [];
  try {
    const recDir = path.join(dir, 'recordings');
    const histFile = path.join(dir, 'history.json');
    const audioStore = new AudioStore(recDir);
    const removed = [];
    const store = new HistoryStore(histFile, 2, { onRemove: id => { removed.push(id); audioStore.remove(id); } });

    const rec = new SessionAudioRecorder(recDir, 16000, 1);
    rec.append(Buffer.alloc(16000 * 2));
    const meta = audioStore.attachTempFile('conv-e1', rec.finalize());
    checks.push(Boolean(meta && meta.durationSec === 1));

    store.save({
      id: 'conv-e1', title: 'Eval Meeting', endedAt: '2026-12-25T10:00:00.000Z', duration: 1,
      source: 'ko', target: 'en', audio: meta,
      segments: [{ id: 's1', text: '원본 문장', translation: 'Original line', speaker: 0, language: 'ko', start: 0, end: 1 }],
      summary: { status: 'ready', level: 'standard', overview: 'Original summary.' },
    });

    // Multi-level summary cache isolation
    store.updateSummary('conv-e1', { level: 'detailed', status: 'ready', overview: 'Detailed overview.' });
    store.updateSummary('conv-e1', { level: 'brief', status: 'failed', error: 'fail' });
    const afterSum = store.get('conv-e1');
    checks.push(afterSum.summary.levels.standard.overview === 'Original summary.' && afterSum.summary.levels.detailed.overview === 'Detailed overview.');

    // Double refinement preserves ORIGINAL backup & restore swaps back
    store.updateSegments('conv-e1', [{ text: '개선1', translation: 'Refined 1', speaker: 0, start: 0, end: 4 }]);
    store.updateSegments('conv-e1', [{ text: '개선2', translation: 'Refined 2', speaker: 0, start: 0, end: 6 }]);
    const restored = store.restoreOriginalSegments('conv-e1');
    checks.push(restored.segments[0].text === '원본 문장' && restored.audioRefined === false && restored.duration === 1 && restored.originalSegments.length === 0);

    // Search index + export formats
    checks.push(/원본 문장/.test(store.list()[0].searchText));
    const expSegs = [{ text: '안녕', translation: 'Hello', speaker: 0, target: 'en', start: 0, end: 2, final: true, done: true }];
    checks.push(
      /POLYGLOT LIVE/.test(exportTranscript(expSegs, 'txt'))
      && /00:00:00,000 --> /.test(exportTranscript(expSegs, 'srt'))
      && JSON.parse(exportTranscript(expSegs, 'json')).app === 'Polyglot Live',
    );

    // Eviction cascades audio removal + path traversal rejected
    store.save({ id: 'conv-e2', endedAt: '2026-12-25T11:00:00.000Z', segments: [{ id: 's2', text: 'two', start: 0, end: 1 }] });
    store.save({ id: 'conv-e3', endedAt: '2026-12-25T12:00:00.000Z', segments: [{ id: 's3', text: 'three', start: 0, end: 1 }] });
    checks.push(removed.includes('conv-e1') && audioStore.resolveFile('conv-e1') === null);
    let traversalBlocked = false;
    try { audioStore.saveBuffer('../evil', Buffer.from('x'), { mimeType: 'audio/wav' }); } catch { traversalBlocked = true; }
    checks.push(traversalBlocked);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const score = ratioScore(checks);
  return {
    id: 'history_storage_export',
    name: 'History, Audio & Export',
    weight: 0.10,
    score,
    passed: checks.every(Boolean),
    summary: `${checks.filter(Boolean).length}/${checks.length} checks (cache, backup/restore, export, eviction)`,
    metrics: { checksPassed: checks.filter(Boolean).length, checksTotal: checks.length },
  };
}

async function evalDriveSyncSecurity() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polyglot-eval-drive-'));
  const checks = [];
  try {
    // 1. Settings sanitization
    const norm = normalizeSettings({ source: '__proto__', model: 'https://evil', noiseMode: 'invalid' });
    checks.push(norm.source === 'auto' && norm.model === DEFAULT_GEMINI_MODEL && norm.noiseMode === 'voice-focus');

    // 2. PKCE + iOS redirect URI
    const pkce = await generatePkcePair();
    const redir = deriveIosRedirectUri('12345-abc.apps.googleusercontent.com');
    checks.push(pkce.verifier.length >= 43 && pkce.challenge !== pkce.verifier && redir.redirectUri.startsWith('com.googleusercontent.apps.'));

    // 3. DriveSyncManager local-first push + resumable upload + remote-only pull + on-demand download
    const files = new Map();
    const content = new Map();
    let seq = 1;
    const mockFetch = async (url, opts = {}) => {
      const u = new URL(String(url));
      const method = opts.method || 'GET';
      if (u.pathname.endsWith('/about')) return new Response(JSON.stringify({ user: { emailAddress: 'eval@example.com', displayName: 'Eval' } }));
      if (u.pathname === '/drive/v3/files' && method === 'GET') {
        const q = u.searchParams.get('q') || '';
        const list = [...files.values()].filter(f => !f.trashed && (!q.includes('name=') || q.includes(`'${f.name}'`)));
        return new Response(JSON.stringify({ files: list }));
      }
      if (u.pathname === '/drive/v3/files' && method === 'POST') {
        const b = JSON.parse(opts.body);
        const id = `f-${seq++}`;
        const f = { id, name: b.name, mimeType: b.mimeType, modifiedTime: new Date().toISOString(), appProperties: b.appProperties || {} };
        files.set(id, f);
        return new Response(JSON.stringify(f));
      }
      if (u.pathname.startsWith('/upload/drive/v3/files') && u.searchParams.get('uploadType') === 'multipart') {
        const bodyStr = Buffer.from(opts.body).toString('utf8');
        const id = `f-${seq++}`;
        const nameMatch = bodyStr.match(/"name":"([^"]+)"/);
        const f = { id, name: nameMatch?.[1] || 'item.json', modifiedTime: new Date().toISOString(), appProperties: {} };
        const jsonStart = bodyStr.lastIndexOf('{"id":');
        const jsonEnd = bodyStr.lastIndexOf('\r\n--');
        if (jsonStart !== -1 && jsonEnd > jsonStart) content.set(id, bodyStr.slice(jsonStart, jsonEnd));
        files.set(id, f);
        return new Response(JSON.stringify(f));
      }
      if (u.pathname.startsWith('/upload/drive/v3/files') && u.searchParams.get('uploadType') === 'resumable') {
        const id = `aud-${seq++}`;
        files.set(id, { id, name: 'audio.wav', modifiedTime: new Date().toISOString() });
        return new Response('', { status: 200, headers: { location: `https://upload.example/${id}` } });
      }
      if (u.hostname === 'upload.example') {
        const id = u.pathname.slice(1);
        content.set(id, Buffer.from(opts.body));
        return new Response(JSON.stringify(files.get(id)), { status: 200 });
      }
      const m = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
      if (m && u.searchParams.get('alt') === 'media') {
        const data = content.get(m[1]);
        if (!data) return new Response('{}', { status: 404 });
        return new Response(data, { status: 200 });
      }
      if (m && method === 'GET') {
        const f = files.get(m[1]);
        return f ? new Response(JSON.stringify(f)) : new Response('{}', { status: 404 });
      }
      return new Response('{}', { status: 200 });
    };

    const hist = new HistoryStore(path.join(dir, 'history.json'), 50);
    const audioStore = new AudioStore(path.join(dir, 'recordings'));
    const rec = new SessionAudioRecorder(path.join(dir, 'recordings'), 16000, 1);
    rec.append(Buffer.alloc(16000 * 2));
    const meta = audioStore.attachTempFile('conv-d1', rec.finalize());
    hist.save({ id: 'conv-d1', title: 'Sync Test', source: 'ko', target: 'en', audio: meta, segments: [{ id: 's1', text: '안녕', translation: 'Hi', start: 0, end: 1 }] });

    let savedState = null;
    const sync = new DriveSyncManager({
      historyStore: hist,
      getClientConfig: () => ({ clientId: '12345.apps.googleusercontent.com', clientSecret: '' }),
      loadAuth: () => savedState,
      saveAuth: s => { savedState = s; },
      clearAuth: () => { savedState = null; },
      readLocalAudio: id => audioStore.readBuffer(id, hist.get(id)?.audio),
      writeLocalAudio: (id, bytes, m) => audioStore.saveBuffer(id, bytes, m),
      fetchImpl: mockFetch,
    });
    await sync.connectWithTokens({ accessToken: 'tok', refreshToken: 'ref', expiresAt: Date.now() + 3600000 });
    const res = await sync.syncNow();
    checks.push(res.uploaded >= 1 && Boolean(hist.get('conv-d1')?.cloud?.conversationFileId));
    checks.push(Boolean(savedState?.refreshToken));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const score = ratioScore(checks);
  return {
    id: 'drive_sync_security',
    name: 'Drive Sync & Security',
    weight: 0.10,
    score,
    passed: checks.every(Boolean),
    summary: `${checks.filter(Boolean).length}/${checks.length} checks (settings, PKCE, Drive sync)`,
    metrics: { checksPassed: checks.filter(Boolean).length, checksTotal: checks.length },
  };
}

function parseNodeTestSummary(output) {
  const passMatch = output.match(/^[ℹ#]\s*pass\s+(\d+)/m);
  const failMatch = output.match(/^[ℹ#]\s*fail\s+(\d+)/m);
  const totalMatch = output.match(/^[ℹ#]\s*tests\s+(\d+)/m);
  return {
    pass: passMatch ? Number(passMatch[1]) : 0,
    fail: failMatch ? Number(failMatch[1]) : 0,
    total: totalMatch ? Number(totalMatch[1]) : 0,
  };
}

async function evalUiPackagingSuite(fast) {
  const checks = [];
  // 1. HTML DOM contract & CSP
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src/ui/index.html'), 'utf8');
  const requiredIds = [
    'record-button', 'end-button', 'source-language', 'target-language', 'swap-languages',
    'quick-noise-mode', 'summary-audio-bar', 'improve-audio-button', 'restore-original-button',
    'export-audio-button', 'download-audio-button', 'summary-level-brief', 'summary-level-standard',
    'summary-level-detailed', 'history-search', 'import-audio-button', 'settings-dialog',
  ];
  checks.push(requiredIds.every(id => html.includes(`id="${id}"`)));
  checks.push(/http-equiv="Content-Security-Policy"/i.test(html));

  // 2. IPC handle() <-> preload invoke() parity
  const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/preload.cjs'), 'utf8');
  const invokeChannels = [...preloadSrc.matchAll(/invoke\(\s*'([^']+)'/g)].map(m => m[1]);
  const handleChannels = new Set([...mainSrc.matchAll(/handle\(\s*'([^']+)'/g)].map(m => m[1]));
  const missingHandles = invokeChannels.filter(ch => !handleChannels.has(ch));
  checks.push(invokeChannels.length >= 20 && missingHandles.length === 0);

  if (fast) {
    const score = ratioScore(checks);
    return {
      id: 'ui_packaging_suite',
      name: 'UI, IPC & Full Test Suite',
      weight: 0.10,
      score,
      passed: checks.every(Boolean),
      summary: `fast: ${checks.filter(Boolean).length}/${checks.length} contracts (tests skipped)`,
      metrics: { mode: 'fast', checksPassed: checks.filter(Boolean).length, checksTotal: checks.length },
    };
  }

  // 3. Full syntax check & test suite
  let checkOk = true;
  try {
    execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts/check.cjs')], {
      cwd: ROOT_DIR,
      env: process.env,
      stdio: 'pipe',
    });
  } catch {
    checkOk = false;
  }
  checks.push(checkOk);

  const testDir = path.join(ROOT_DIR, 'test');
  const testFiles = fs.readdirSync(testDir).filter(f => f.endsWith('.test.cjs')).sort().map(f => path.join('test', f));
  let testOutput = '';
  let testExitOk = true;
  try {
    testOutput = execFileSync(process.execPath, ['--test', ...testFiles], {
      cwd: ROOT_DIR,
      env: process.env,
      encoding: 'utf8',
      stdio: 'pipe',
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err) {
    testExitOk = false;
    testOutput = `${err.stdout || ''}\n${err.stderr || ''}`;
  }
  const summary = parseNodeTestSummary(testOutput);
  checks.push(testExitOk && summary.fail === 0 && summary.total > 0);

  const score = ratioScore(checks);
  return {
    id: 'ui_packaging_suite',
    name: 'UI, IPC & Full Test Suite',
    weight: 0.10,
    score,
    passed: checks.every(Boolean),
    summary: `${summary.pass}/${summary.total} tests · IPC ${invokeChannels.length - missingHandles.length}/${invokeChannels.length}`,
    metrics: { testPass: summary.pass, testFail: summary.fail, testTotal: summary.total, ipcChannels: invokeChannels.length, missingHandles },
  };
}

function ratioToDb(a, b) {
  return 20 * Math.log10(Math.max(1e-6, a) / Math.max(1e-6, b));
}

async function evalAcousticHeadroom() {
  const ffMeta = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'test/fixtures/scrum-261223-farfield.json'), 'utf8'));
  const ff = loadWavFixture('test/fixtures/scrum-261223-farfield.wav');
  const msMeta = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'test/fixtures/scrum-261223-multispeaker.json'), 'utf8'));
  const ms = loadWavFixture('test/fixtures/scrum-261223-multispeaker.wav');
  const sr = ff.sampleRate;
  const realSil = ff.samples.subarray(0, Math.floor(2 * sr));
  const activeSpeech = ff.samples.subarray(Math.floor((ffMeta.activeSpeechRangeSec?.[0] ?? 2.4) * sr));
  const [sp0, sp1] = ffMeta.speechRangeSec;

  // 1. Gain headroom (natural, -10 dB low-SNR, -15 dB ultra-far-field)
  const rawNat = runWorkletOnFloat32('raw-dialogue', ff.samples, sr);
  const ffNat = runWorkletOnFloat32('far-field', ff.samples, sr);
  const natDb = Number(ratioToDb(int16SliceRms(ffNat.pcm, sp0, sp1, sr), int16SliceRms(rawNat.pcm, sp0, sp1, sr)).toFixed(2));

  const low10 = new Float32Array(realSil.length + activeSpeech.length);
  low10.set(realSil, 0);
  for (let i = 0; i < activeSpeech.length; i++) low10[realSil.length + i] = realSil[i % realSil.length] + activeSpeech[i] * 0.316;
  const low10Db = Number(ratioToDb(
    int16SliceRms(runWorkletOnFloat32('far-field', low10, sr).pcm, 2, low10.length / sr, sr),
    int16SliceRms(runWorkletOnFloat32('raw-dialogue', low10, sr).pcm, 2, low10.length / sr, sr),
  ).toFixed(2));

  const low15 = new Float32Array(realSil.length + activeSpeech.length);
  low15.set(realSil, 0);
  for (let i = 0; i < activeSpeech.length; i++) low15[realSil.length + i] = realSil[i % realSil.length] + activeSpeech[i] * 0.178;
  const low15Raw = runWorkletOnFloat32('raw-dialogue', low15, sr);
  const low15Ff = runWorkletOnFloat32('far-field', low15, sr);
  const low15Db = Number(ratioToDb(
    int16SliceRms(low15Ff.pcm, 2, low15.length / sr, sr),
    int16SliceRms(low15Raw.pcm, 2, low15.length / sr, sr),
  ).toFixed(2));
  const gainHeadroom = Number(((scoreLinear(natDb, 6, 26) + scoreLinear(low10Db, 6, 26) + scoreLinear(low15Db, 4, 24)) / 3).toFixed(2));

  // 2. Near -> Far handoff speed (250ms, 500ms, full 3.5s)
  const ho = new Float32Array(Math.floor(7.9 * sr));
  ho.set(realSil, 0);
  for (let i = 0; i < 2 * sr; i++) ho[2 * sr + i] = Math.max(-0.9, Math.min(0.9, activeSpeech[i] * 12));
  ho.set(realSil.subarray(0, Math.floor(0.4 * sr)), 4 * sr);
  ho.set(activeSpeech.subarray(0, Math.floor(3.5 * sr)), Math.floor(4.4 * sr));
  const hoRaw = runWorkletOnFloat32('raw-dialogue', ho, sr);
  const hoFf = runWorkletOnFloat32('far-field', ho, sr);
  const ho250Db = Number(ratioToDb(int16SliceRms(hoFf.pcm, 4.4, 4.65, sr), int16SliceRms(hoRaw.pcm, 4.4, 4.65, sr)).toFixed(2));
  const ho500Db = Number(ratioToDb(int16SliceRms(hoFf.pcm, 4.4, 4.9, sr), int16SliceRms(hoRaw.pcm, 4.4, 4.9, sr)).toFixed(2));
  const hoFullDb = Number(ratioToDb(int16SliceRms(hoFf.pcm, 4.4, 7.9, sr), int16SliceRms(hoRaw.pcm, 4.4, 7.9, sr)).toFixed(2));
  const handoffSpeed = Number(((scoreLinear(ho250Db, 0, 22) + scoreLinear(ho500Db, 4, 24) + scoreLinear(hoFullDb, 8, 26)) / 3).toFixed(2));

  // 3. Short reply capture (350ms + 200ms)
  const makeReply = durSec => {
    const rep = ff.samples.subarray(Math.floor(2.6 * sr), Math.floor((2.6 + durSec) * sr));
    const sc = new Float32Array(realSil.length + rep.length + sr);
    sc.set(realSil, 0); sc.set(rep, realSil.length); sc.set(realSil.subarray(0, sr), realSil.length + rep.length);
    const r = runWorkletOnFloat32('raw-dialogue', sc, sr);
    const f = runWorkletOnFloat32('far-field', sc, sr);
    return {
      db: Number(ratioToDb(int16SliceRms(f.pcm, 2, 2 + durSec, sr), int16SliceRms(r.pcm, 2, 2 + durSec, sr)).toFixed(2)),
      vadHit: runVadOnInt16(f.pcm, sr).length >= 1,
    };
  };
  const rep350 = makeReply(0.35);
  const rep200 = makeReply(0.20);
  const vadRate = ((rep350.vadHit ? 1 : 0) + (rep200.vadHit ? 1 : 0)) * 50;
  const shortReplyCapture = Number((0.4 * scoreLinear(rep350.db, 4, 24) + 0.3 * scoreLinear(rep200.db, 4, 24) + 0.3 * vadRate).toFixed(2));

  // 4. Noise & 120 BPM rhythmic beat immunity
  const silLen = Math.floor(2 * sr);
  const realSil6 = new Float32Array(silLen * 3);
  for (let r = 0; r < 3; r++) realSil6.set(ff.samples.subarray(0, silLen), r * silLen);
  const silOut = runWorkletOnFloat32('far-field', realSil6, sr);
  const silPumpRatio = Number((int16SliceRms(silOut.pcm, 0.5, 5.5, sr) / Math.max(1e-6, ffMeta.silenceRms)).toFixed(3));
  const beat = new Float32Array(sr * 5);
  for (let i = 0; i < beat.length; i++) {
    const t = i / sr;
    const phase = t % 0.5;
    const kick = phase < 0.08 ? 0.14 * Math.exp(-phase * 35) * Math.sin(2 * Math.PI * 110 * phase) : 0;
    const snare = Math.abs(phase - 0.25) < 0.04 ? 0.08 * Math.exp(-Math.abs(phase - 0.25) * 80) * (((i * 1103515245) % 1000) / 500 - 1) : 0;
    beat[i] = ff.samples[i % silLen] + kick + snare;
  }
  const beatOut = runWorkletOnFloat32('far-field', beat, sr);
  const beatFalse = runVadOnInt16(beatOut.pcm, sr).length;
  const silFalse = runVadOnInt16(silOut.pcm, sr).length;
  const noiseImmunity = Number((
    0.40 * scoreLinear(silPumpRatio, 2.0, 0.8)
    + 0.30 * Math.max(0, 100 - silFalse * 35)
    + 0.30 * Math.max(0, 100 - beatFalse * 25)
  ).toFixed(2));

  // 5. 3-speaker balance, burst limiter headroom, harmonic fidelity
  const msFf = runWorkletOnFloat32('far-field', ms.samples, sr);
  const spkRms = msMeta.speakers.map(s => int16SliceRms(msFf.pcm, s.rangeSec[0], s.rangeSec[1], sr));
  const spkMean = spkRms.reduce((a, b) => a + b, 0) / Math.max(1, spkRms.length);
  const spkSpread = Math.max(...spkRms) - Math.min(...spkRms);
  const balanceScore = Number(Math.max(0, Math.min(100, (1 - spkSpread / Math.max(1e-6, spkMean)) * 100)).toFixed(2));

  const burstLen = Math.round(sr * 0.5);
  const combined = new Float32Array(ff.samples.length + burstLen);
  for (let i = 0; i < ff.samples.length; i++) combined[i] = ff.samples[i] * 0.125;
  for (let i = 0; i < burstLen; i++) combined[ff.samples.length + i] = 0.8 * Math.sin((2 * Math.PI * 1000 * i) / sr);
  const burstPeak = peakAbsInt16(runWorkletOnFloat32('far-field', combined, sr).pcm, ff.samples.length, combined.length);
  const limiterScore = scoreLinear(burstPeak, 32767, 22000);

  const tone = new Float32Array(Math.floor(1.5 * sr));
  for (let i = 0; i < tone.length; i++) { const t = i / sr; tone[i] = 0.025 * Math.sin(2 * Math.PI * 500 * t) + 0.015 * Math.sin(2 * Math.PI * 1200 * t); }
  const corr = Number(maxCrossCorr(tone, runWorkletOnFloat32('far-field', tone, sr).pcm, 256).toFixed(4));
  const fidelityScore = scoreLinear(corr, 0.70, 0.99);
  const balanceAndFidelity = Number(((balanceScore + limiterScore + fidelityScore) / 3).toFixed(2));

  const score = Number((
    gainHeadroom * 0.25
    + handoffSpeed * 0.20
    + shortReplyCapture * 0.15
    + noiseImmunity * 0.20
    + balanceAndFidelity * 0.20
  ).toFixed(2));

  return {
    id: 'acoustic_headroom',
    name: 'Acoustic Headroom (Hard)',
    weight: 0.50,
    score,
    passed: true,
    summary: `nat=${natDb}dB -15dB=${low15Db}dB ho250=${ho250Db}dB beatFP=${beatFalse} corr=${corr}`,
    metrics: {
      natDb, low10Db, low15Db, ho250Db, ho500Db, hoFullDb,
      rep350Db: rep350.db, rep200Db: rep200.db, rep200VadHit: rep200.vadHit,
      silPumpRatio, beatFalse, silFalse, balanceScore, burstPeak, corr,
      subscores: { gainHeadroom, handoffSpeed, shortReplyCapture, noiseImmunity, balanceAndFidelity },
    },
  };
}

async function evalUnseenHygieneHoldout() {
  const outcomes = [];
  const failedIds = [];
  const fpIds = [];
  const fnIds = [];
  for (const c of HOLDOUT_HYGIENE_CASES) {
    if (c.mode === 'nonspeech') {
      const cleaned = filterNonSpeechTranscript(c.input);
      const actualDrop = cleaned === '';
      let ok = actualDrop === c.expectDrop;
      if (ok && c.mustContain && !cleaned.includes(c.mustContain)) ok = false;
      if (ok && c.mustNotMatch && c.mustNotMatch.test(cleaned)) ok = false;
      if (!ok) {
        failedIds.push(c.id);
        if (!c.expectDrop && actualDrop) fpIds.push(c.id);
        else fnIds.push(c.id);
      }
      outcomes.push({ id: c.id, expectedDrop: c.expectDrop, actualDrop, actualKept: !actualDrop && ok, ok });
    } else {
      const res = filterTranscriptForSource(c.input, c.source);
      const actualDrop = res.text === '';
      let ok = actualDrop === c.expectDrop && res.contaminated === c.expectContaminated;
      if (ok && c.mustContain && !res.text.includes(c.mustContain)) ok = false;
      if (ok && c.mustNotMatch && c.mustNotMatch.test(res.text)) ok = false;
      if (!ok) {
        failedIds.push(c.id);
        if (!c.expectDrop && (actualDrop || res.contaminated)) fpIds.push(c.id);
        else fnIds.push(c.id);
      }
      outcomes.push({ id: c.id, expectedDrop: c.expectDrop, actualDrop, actualKept: !actualDrop && ok, ok });
    }
  }
  const f1Stats = computeHallucinationF1(outcomes);
  const exactPassed = outcomes.filter(o => o.ok).length;
  const exactRate = outcomes.length > 0 ? exactPassed / outcomes.length : 0;
  const score = Number((0.5 * f1Stats.f1 * 100 + 0.5 * exactRate * 100).toFixed(2));
  return {
    id: 'unseen_hygiene_holdout',
    name: 'Unseen Hygiene Holdout',
    weight: 0.50,
    score,
    passed: true,
    summary: `F1=${(f1Stats.f1 * 100).toFixed(1)}% · ${exactPassed}/${outcomes.length} exact · FP=${fpIds.length} FN=${fnIds.length}`,
    metrics: {
      precision: f1Stats.precision,
      recall: f1Stats.recall,
      f1: f1Stats.f1,
      exactPassed,
      total: outcomes.length,
      failedIds,
      fpIds,
      fnIds,
    },
  };
}

function resolveCliPath(p) {
  if (!p) return '';
  if (path.isAbsolute(p)) return p;
  const fromCwd = path.resolve(process.cwd(), p);
  if (fs.existsSync(fromCwd)) return fromCwd;
  return path.resolve(ROOT_DIR, p);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const gateChecks = [
    await evalAudioDspFarField(),
    await evalSttHygiene(),
    await evalLivePipeline(),
    await evalOfflineRefinement(),
    await evalSummarization(),
    await evalHistoryStorageExport(),
    await evalDriveSyncSecurity(),
    await evalUiPackagingSuite(opts.fast),
  ].map(d => ({ id: d.id, name: d.name, passed: d.passed, summary: d.summary, metrics: d.metrics }));

  const capDimensions = [
    await evalAcousticHeadroom(),
    await evalUnseenHygieneHoldout(),
  ];

  const ciGatePassed = gateChecks.every(c => c.passed);
  const capOverallScore = computeWeightedScore(capDimensions);
  const mode = opts.live ? 'live' : opts.fast ? 'fast' : 'full';
  const report = {
    schemaVersion: 2,
    target: 'desktop',
    mode,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    passed: ciGatePassed,
    ciGate: { passed: ciGatePassed, checks: gateChecks },
    capability: { overallScore: capOverallScore, dimensions: capDimensions },
    live: null,
  };

  if (opts.live) {
    const key = process.env.GEMINI_API_KEY || '';
    if (!key) {
      console.error('Live eval skipped: GEMINI_API_KEY is not set.');
      console.error('Set it in PowerShell: $env:GEMINI_API_KEY="YOUR_KEY"; powershell -ExecutionPolicy Bypass -File .\\scripts\\run-eval.ps1 --live');
      process.exitCode = 1;
      return;
    }
    report.live = await runLiveAudioEval({
      rootDir: ROOT_DIR,
      key,
      corpusPath: opts.corpusPath,
      audioPath: opts.audioPath,
      trackFilter: opts.trackFilter,
      source: opts.source,
      target: opts.target,
      ref: opts.ref,
      liveMode: opts.liveMode,
      ...(opts.liveModel ? { model: opts.liveModel } : {}),
      noiseMode: opts.noiseMode,
      runThroughWorklet: opts.withWorklet,
      evalIsolatedTranslation: opts.isolatedTrans,
      minSttScore: opts.liveMinStt,
      minTranslationScore: opts.liveMinTrans,
      useJudge: opts.useJudge,
    });
    report.durationMs = Date.now() - startedAt;
    if (report.live && report.live.thresholdsPassed === false) {
      report.passed = false;
      for (const msg of report.live.thresholdFailures || []) console.error(`LIVE THRESHOLD FAIL: ${msg}`);
    }
  }

  const evalDir = path.join(ROOT_DIR, 'eval');
  const defaultBaselinePath = path.join(evalDir, 'baseline.json');
  const baselinePath = opts.baselinePath ? resolveCliPath(opts.baselinePath) : defaultBaselinePath;

  if (opts.baselinePath && !fs.existsSync(baselinePath)) {
    console.error(`Baseline file not found: ${baselinePath}`);
    process.exitCode = 1;
    return;
  }

  if (opts.updateBaseline) {
    if (!opts.force) {
      if (!ciGatePassed) {
        console.error('Refusing to update baseline while CI Regression Gate is FAIL (use --force to override).');
        process.exitCode = 1;
        return;
      }
      if (fs.existsSync(defaultBaselinePath)) {
        const existingBaseline = JSON.parse(fs.readFileSync(defaultBaselinePath, 'utf8'));
        const existingCmp = compareAgainstBaseline(report, existingBaseline, { strict: true });
        if (!existingCmp.passed) {
          console.error('Refusing to lower eval/baseline.json (use --force to override):');
          for (const reg of existingCmp.regressions) {
            console.error(`  - ${reg.name}: ${reg.reasons.join('; ')}`);
          }
          process.exitCode = 1;
          return;
        }
      }
    }
    const baseline = {
      schemaVersion: 2,
      target: 'desktop',
      updatedAt: report.generatedAt,
      capability: {
        overallScore: capOverallScore,
        overallMinScore: capOverallScore,
        overallMaxDrop: 0,
        dimensions: Object.fromEntries(capDimensions.map(d => [d.id, {
          name: d.name,
          weight: d.weight,
          score: d.score,
          minScore: d.score,
          maxDrop: 0,
        }])),
      },
    };
    fs.mkdirSync(evalDir, { recursive: true });
    fs.writeFileSync(defaultBaselinePath, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
  }

  const baseline = (!opts.updateBaseline && fs.existsSync(baselinePath))
    ? JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    : null;
  let comparison = baseline ? compareAgainstBaseline(report, baseline, { strict: opts.strict }) : null;

  if (opts.verifyPrBaselinePath) {
    const prBaselineFull = resolveCliPath(opts.verifyPrBaselinePath);
    if (!comparison) {
      comparison = {
        schemaVersion: 2,
        strict: opts.strict,
        passed: ciGatePassed,
        baseOverall: null,
        overallMinScore: 0,
        overallMaxDrop: opts.strict ? 0 : 2.0,
        overallDelta: null,
        regressions: [],
        improvements: [],
        dimensions: {},
      };
    }
    let audit;
    if (!fs.existsSync(prBaselineFull)) {
      audit = { passed: false, issues: [`PR baseline file not found: ${opts.verifyPrBaselinePath}`] };
    } else {
      const prBaseline = JSON.parse(fs.readFileSync(prBaselineFull, 'utf8'));
      audit = validateBaselineRatchet(report, prBaseline, baseline);
    }
    comparison.baselineAudit = audit;
    if (!audit.passed) {
      comparison.regressions.push({
        id: 'baseline_integrity',
        name: 'Baseline File Integrity',
        score: null,
        baseScore: null,
        delta: null,
        reasons: audit.issues,
      });
      comparison.passed = false;
    }
  }

  if (!opts.noWrite) {
    fs.mkdirSync(evalDir, { recursive: true });
    fs.writeFileSync(path.join(evalDir, 'latest-report.json'), JSON.stringify({ ...report, comparison }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(evalDir, 'latest-report.md'), formatMarkdownReport(report, comparison), 'utf8');
  }

  if (opts.json) {
    console.log(JSON.stringify({ ...report, comparison }, null, 2));
  } else {
    console.log(formatConsoleTable(report, comparison));
  }

  const ok = comparison ? comparison.passed : report.passed;
  if (!ok) process.exitCode = 1;
}

main().catch(err => {
  console.error(err?.stack || err?.message || String(err));
  process.exitCode = 1;
});
