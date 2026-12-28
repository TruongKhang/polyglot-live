'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { SpeechSession } = require('../src/speech.cjs');
const { encodeWav, VadSegmenter } = require('../src/vad.cjs');
const PolyglotAudioDSP = require('../src/ui/audio-dsp.js');

function pcmBlock(durationMs, amplitude = 0, sampleRate = 16000, freqHz = 1000) {
  const samples = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(samples * 2);
  if (amplitude !== 0) {
    for (let i = 0; i < samples; i++) {
      const value = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
      buf.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * 2);
    }
  }
  return buf;
}

function mixBlocks(durationMs, tones, sampleRate = 16000) {
  const samples = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    let sum = 0;
    for (const [freqHz, amplitude] of tones) {
      sum += amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
    }
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum))), i * 2);
  }
  return buf;
}

function rmsOfInt16(samples) {
  let energy = 0;
  for (let i = 0; i < samples.length; i++) {
    const n = samples[i] / 32768;
    energy += n * n;
  }
  return Math.sqrt(energy / samples.length);
}

function loadWorkletProcessor(sr = 16000) {
  let Processor;
  const output = [];
  const context = {
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: data => output.push(data) }; } },
    registerProcessor: (_name, implementation) => { Processor = implementation; },
    Int16Array,
    Math,
    sampleRate: sr,
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/ui/audio-worklet.js'), 'utf8'), context);
  return { Processor, output };
}

test('microphone worklet emits bounded PCM16 packets and flushes the final partial packet', () => {
  let Processor;
  const output = [];
  const context = {
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: data => output.push(data) }; } },
    registerProcessor: (_name, implementation) => { Processor = implementation; },
    Int16Array,
    Math,
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/ui/audio-worklet.js'), 'utf8'), context);
  const capture = new Processor();
  const samples = new Float32Array(1024); samples[0] = -2; samples[1] = 2;
  capture.process([[samples]]);
  assert.equal(output.length, 1); assert.equal(output[0].audio.byteLength, 2048);
  const pcm = new Int16Array(output[0].audio);
  assert.equal(pcm[0], -32768); assert.equal(pcm[1], 32767);
  capture.process([[new Float32Array(128).fill(.5)]]);
  capture.port.onmessage({ data: 'flush' });
  assert.equal(output.length, 2); assert.equal(output[1].audio.byteLength, 256);
  assert.equal(output[1].flushed, true);
  capture.port.onmessage({ data: 'flush' });
  assert.equal(output.length, 3); assert.equal(output[2].audio, undefined);
});

test('speech transport sends PCM bytes exactly and rejects invalid or oversized packets', () => {
  const speech = new SpeechSession({ sttProvider: 'deepgram' }, {}, () => {});
  const sent = [];
  speech.socket = { readyState: 1, bufferedAmount: 0, send: bytes => sent.push(bytes), terminate() {} };
  speech.audio(new Int16Array([-32768, 32767]).buffer);
  speech.audio(new Uint8Array(3).buffer);
  speech.audio(new Uint8Array(65538).buffer);
  assert.equal(sent.length, 1); assert.deepEqual([...sent[0]], [0, 128, 255, 127]);
  speech.stopping = true; speech.audio(new Int16Array([1, 2]).buffer);
  assert.equal(sent.length, 1);
  speech.dispose();
});

test('audio backpressure stops the stream and reports lost real-time connectivity', () => {
  const events = [], sent = [];
  const speech = new SpeechSession({ sttProvider: 'deepgram' }, {}, event => events.push(event));
  speech.socket = { readyState: 1, bufferedAmount: 2 * 1024 * 1024, send: bytes => sent.push(bytes), terminate() {} };
  speech.audio(new Int16Array([1, 2]).buffer);
  assert.equal(speech.stopping, true); assert.match(events[0].message, /too slow/);
  assert.equal(JSON.parse(sent[0]).type, 'CloseStream');
  speech.dispose();
});

test('encodeWav writes a valid 44-byte RIFF/WAVE header around PCM16 data', () => {
  const pcm = Buffer.from([1, 0, 255, 127]);
  const wav = encodeWav(pcm, 16000, 1);
  assert.equal(wav.byteLength, 48);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 40);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(28), 32000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 4);
});

test('VadSegmenter includes pre-roll, trims trailing silence, soft-splits breath pauses, and drops short clicks', () => {
  const utterances = [];
  const vad = new VadSegmenter({
    sampleRate: 16000,
    preRollMs: 200,
    silenceMs: 450,
    softSplitMs: 900,
    softSilenceMs: 180,
    minSpeechMs: 250,
    maxUtteranceMs: 1400,
    keepTrailingSilenceMs: 130,
    onUtterance: item => utterances.push(item),
  });

  // Short click (< 250 ms) should be discarded even with trailing silence.
  vad.push(pcmBlock(128, 10000));
  vad.push(pcmBlock(512, 0));
  assert.equal(utterances.length, 0);

  // Leading silence (3x64ms = 192ms <= 200ms pre-roll) is kept; excess trailing silence is trimmed.
  vad.reset(5);
  for (let i = 0; i < 3; i++) vad.push(pcmBlock(64, 0));
  for (let i = 0; i < 6; i++) vad.push(pcmBlock(64, 10000));
  for (let i = 0; i < 8; i++) vad.push(pcmBlock(64, 0));
  assert.equal(utterances.length, 1);
  assert.equal(utterances[0].start, 5);
  assert.ok(utterances[0].duration < 0.85, 'excess trailing silence should be trimmed');
  assert.equal(utterances[0].wav.toString('ascii', 0, 4), 'RIFF');

  // After softSplitMs of continuous speech, a brief 192ms breath pause triggers an early split.
  for (let i = 0; i < 13; i++) vad.push(pcmBlock(64, 10000));
  for (let i = 0; i < 3; i++) vad.push(pcmBlock(64, 0));
  assert.equal(utterances.length, 2);

  // Continuous speech exceeding maxUtteranceMs emits automatically without waiting for silence.
  for (let i = 0; i < 23; i++) vad.push(pcmBlock(64, 10000));
  assert.equal(utterances.length, 3);

  // Explicit flush emits active speech immediately.
  for (let i = 0; i < 5; i++) vad.push(pcmBlock(64, 10000));
  vad.flush();
  assert.equal(utterances.length, 4);
});

test('adaptive VadSegmenter captures soft speech, short replies, and carries overlap on forced splits', () => {
  const utterances = [];
  const vad = new VadSegmenter({
    sampleRate: 16000,
    silenceMs: 380,
    softSplitMs: 900,
    softSilenceMs: 160,
    maxUtteranceMs: 700,
    forcedOverlapMs: 192,
    onUtterance: item => utterances.push(item),
  });

  // 1. Soft speech (amplitude 350 => RMS ~0.0107 < old 0.014 threshold) & short 192ms reply (>= 180ms default).
  for (let i = 0; i < 5; i++) vad.push(pcmBlock(64, 20)); // very low background noise floor
  for (let i = 0; i < 3; i++) vad.push(pcmBlock(64, 350)); // 192ms soft reply
  for (let i = 0; i < 7; i++) vad.push(pcmBlock(64, 20)); // 448ms silence -> emits
  assert.equal(utterances.length, 1);
  assert.ok(utterances[0].duration >= 0.19);

  // 2. Continuous loud speech reaching maxUtteranceMs triggers forced split with trailing pre-roll overlap.
  vad.reset(10);
  // 11 * 64ms = 704ms >= 700ms maxUtteranceMs -> forcedSplit!
  for (let i = 0; i < 11; i++) vad.push(pcmBlock(64, 8000));
  assert.equal(utterances.length, 2);
  assert.ok(vad.preRollBytes > 0, 'forced split should retain boundary overlap in preRoll');
  assert.ok(vad.preRoll.length >= 3, 'overlap should preserve ~192ms of trailing chunks');

  // Next speech resumes immediately with the carried pre-roll included.
  for (let i = 0; i < 4; i++) vad.push(pcmBlock(64, 8000));
  vad.flush();
  assert.equal(utterances.length, 3);
  assert.ok(utterances[2].duration >= 0.44, 'second segment should include 192ms overlap + 256ms new speech');
});

test('PolyglotAudioDSP builds safe media constraints and voice processing chains', () => {
  const defaultConstraints = PolyglotAudioDSP.getMediaConstraints();
  assert.equal(defaultConstraints.deviceId, undefined);
  assert.equal(defaultConstraints.channelCount, 1);
  assert.equal(defaultConstraints.echoCancellation, false);
  assert.equal(defaultConstraints.noiseSuppression, true);
  assert.equal(defaultConstraints.autoGainControl, true);

  const rawConstraints = PolyglotAudioDSP.getMediaConstraints('mic-123', 'raw-dialogue');
  assert.deepEqual(rawConstraints.deviceId, { exact: 'mic-123' });
  assert.equal(rawConstraints.echoCancellation, false);
  assert.equal(rawConstraints.noiseSuppression, false);
  assert.equal(rawConstraints.autoGainControl, true);

  function createMockContext() {
    const created = [];
    const makeNode = kind => {
      const node = {
        kind,
        type: '',
        frequency: { value: 0 },
        Q: { value: 0 },
        gain: { value: 0 },
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 0 },
        attack: { value: 0 },
        release: { value: 0 },
        connectedTo: [],
        disconnected: 0,
        connect(target) { this.connectedTo.push(target); },
        disconnect() { this.disconnected++; },
      };
      created.push(node);
      return node;
    };
    return {
      created,
      createBiquadFilter: () => makeNode('biquad'),
      createDynamicsCompressor: () => makeNode('compressor'),
    };
  }

  const source = {
    connectedTo: [],
    disconnectedArgs: [],
    connect(target) { this.connectedTo.push(target); },
    disconnect(arg) { this.disconnectedArgs.push(arg); },
  };

  // voice-focus chain: HP(105) -> Peaking(2200, +3dB) -> LP(6800) -> Compressor
  const focusCtx = createMockContext();
  const focusChain = PolyglotAudioDSP.createVoiceChain(focusCtx, source, 'voice-focus');
  assert.equal(focusCtx.created.length, 4);
  const [hp, peaking, lp, comp] = focusCtx.created;
  assert.equal(hp.type, 'highpass');
  assert.equal(hp.frequency.value, 105);
  assert.equal(hp.Q.value, 0.707);
  assert.equal(peaking.type, 'peaking');
  assert.equal(peaking.frequency.value, 2200);
  assert.equal(peaking.Q.value, 1.0);
  assert.equal(peaking.gain.value, 3.0);
  assert.equal(lp.type, 'lowpass');
  assert.equal(lp.frequency.value, 6800);
  assert.equal(lp.Q.value, 0.707);
  assert.equal(comp.kind, 'compressor');
  assert.equal(comp.threshold.value, -24);
  assert.equal(comp.knee.value, 18);
  assert.equal(comp.ratio.value, 3);
  assert.equal(comp.attack.value, 0.005);
  assert.equal(comp.release.value, 0.12);
  assert.equal(source.connectedTo[0], hp);
  assert.equal(hp.connectedTo[0], peaking);
  assert.equal(peaking.connectedTo[0], lp);
  assert.equal(lp.connectedTo[0], comp);
  assert.equal(focusChain.outputNode, comp);
  focusChain.disconnect();
  assert.equal(source.disconnectedArgs[0], hp);
  for (const node of focusCtx.created) assert.equal(node.disconnected, 1);

  // raw-dialogue chain: HP(85) only
  const rawCtx = createMockContext();
  const rawSource = {
    connectedTo: [],
    disconnectedArgs: [],
    connect(target) { this.connectedTo.push(target); },
    disconnect(arg) { this.disconnectedArgs.push(arg); },
  };
  const rawChain = PolyglotAudioDSP.createVoiceChain(rawCtx, rawSource, 'raw-dialogue');
  assert.equal(rawCtx.created.length, 1);
  assert.equal(rawCtx.created[0].type, 'highpass');
  assert.equal(rawCtx.created[0].frequency.value, 85);
  assert.equal(rawChain.outputNode, rawCtx.created[0]);
  rawChain.disconnect();
  assert.equal(rawCtx.created[0].disconnected, 1);
});

test('audio-worklet voice-focus attenuates steady low-frequency hum while passing speech-band signal', () => {
  const { Processor, output } = loadWorkletProcessor(16000);
  const capture = new Processor();
  capture.port.onmessage({ data: { type: 'config', noiseMode: 'voice-focus' } });

  const sr = 16000;
  const blockSize = 1024;
  // Feed 1.2s (~19 packets) of steady 80 Hz + 200 Hz hum so hang-time + release settle to 0.18.
  let phase = 0;
  let lastHumRms = 0;
  let inputHumRms = 0;
  for (let p = 0; p < 19; p++) {
    const frame = new Float32Array(blockSize);
    let e = 0;
    for (let i = 0; i < blockSize; i++) {
      const t = (phase + i) / sr;
      const s = 0.25 * Math.sin(2 * Math.PI * 80 * t) + 0.25 * Math.sin(2 * Math.PI * 200 * t);
      frame[i] = s;
      e += s * s;
    }
    phase += blockSize;
    inputHumRms = Math.sqrt(e / blockSize);
    capture.process([[frame]]);
    lastHumRms = rmsOfInt16(new Int16Array(output[output.length - 1].audio));
  }
  const humRatio = lastHumRms / inputHumRms;
  assert.ok(humRatio < 0.25, `expected steady hum to be attenuated by Wiener + gate, got ${humRatio.toFixed(3)}`);
  assert.ok(humRatio > 0.04, `expected soft attenuation (never hard-zeroed), got ${humRatio.toFixed(3)}`);

  // Now feed 0.5s (8 packets) of 1000 Hz speech-band signal and verify it opens back to ~1.0 gain.
  let inputSpeechRms = 0;
  let lastSpeechRms = 0;
  for (let p = 0; p < 8; p++) {
    const frame = new Float32Array(blockSize);
    let e = 0;
    for (let i = 0; i < blockSize; i++) {
      const t = (phase + i) / sr;
      const s = 0.35 * Math.sin(2 * Math.PI * 1000 * t);
      frame[i] = s;
      e += s * s;
    }
    phase += blockSize;
    inputSpeechRms = Math.sqrt(e / blockSize);
    capture.process([[frame]]);
    lastSpeechRms = rmsOfInt16(new Int16Array(output[output.length - 1].audio));
  }
  const speechRatio = lastSpeechRms / inputSpeechRms;
  assert.ok(speechRatio > 0.85, `expected speech-band signal near full level, got ${speechRatio.toFixed(3)}`);

  // Verify raw-dialogue mode does not attenuate the low-frequency hum.
  const raw = loadWorkletProcessor(16000);
  const rawCapture = new raw.Processor();
  rawCapture.port.onmessage({ data: { type: 'config', noiseMode: 'raw-dialogue' } });
  let rawHumRatio = 0;
  for (let p = 0; p < 12; p++) {
    const frame = new Float32Array(blockSize);
    let e = 0;
    for (let i = 0; i < blockSize; i++) {
      const t = (p * blockSize + i) / sr;
      const s = 0.25 * Math.sin(2 * Math.PI * 80 * t) + 0.25 * Math.sin(2 * Math.PI * 200 * t);
      frame[i] = s;
      e += s * s;
    }
    rawCapture.process([[frame]]);
    rawHumRatio = rmsOfInt16(new Int16Array(raw.output[raw.output.length - 1].audio)) / Math.sqrt(e / blockSize);
  }
  assert.ok(rawHumRatio > 0.98, `expected raw-dialogue pass-through, got ${rawHumRatio.toFixed(3)}`);
});

test('VadSegmenter rejects steady bass/music hum and detects foreground voice mixed over background noise', () => {
  const utterances = [];
  const vad = new VadSegmenter({
    sampleRate: 16000,
    silenceMs: 380,
    minSpeechMs: 180,
    onUtterance: item => utterances.push(item),
  });

  // 1. 4 seconds of steady 80 Hz + 200 Hz background bass/hum should emit zero utterances.
  const bgTones = [[80, 3000], [200, 3000]];
  for (let i = 0; i < 64; i++) {
    vad.push(mixBlocks(64, bgTones));
  }
  vad.flush();
  assert.equal(utterances.length, 0, 'pure low-frequency background music/hum must not trigger utterances');
  assert.ok(vad.voiceNoiseFloor >= 0.0015 && vad.voiceNoiseFloor <= 0.06);

  // 2. Foreground voice-band speech (1000 Hz + 1800 Hz) mixed over that same background noise triggers cleanly.
  const speechOverBg = [[80, 3000], [200, 3000], [1000, 4500], [1800, 2500]];
  for (let i = 0; i < 10; i++) vad.push(mixBlocks(64, bgTones));
  for (let i = 0; i < 8; i++) vad.push(mixBlocks(64, speechOverBg)); // 512ms speech
  for (let i = 0; i < 8; i++) vad.push(mixBlocks(64, bgTones)); // 512ms bg-only -> emits
  assert.equal(utterances.length, 1, 'foreground voice-band speech over background noise must be detected');
  assert.ok(utterances[0].duration >= 0.5);

  // 3. Explicit fixedSpeechThreshold keeps broadband legacy behavior intact.
  const fixedUtterances = [];
  const fixedVad = new VadSegmenter({
    sampleRate: 16000,
    speechThreshold: 0.05,
    silenceMs: 300,
    minSpeechMs: 180,
    onUtterance: item => fixedUtterances.push(item),
  });
  for (let i = 0; i < 6; i++) fixedVad.push(mixBlocks(64, bgTones));
  for (let i = 0; i < 6; i++) fixedVad.push(pcmBlock(64, 0));
  assert.equal(fixedUtterances.length, 1, 'fixedSpeechThreshold should still trigger on broadband RMS');
});

function loadWavFixture(relPath) {
  const buf = fs.readFileSync(require('node:path').join(__dirname, relPath));
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  const sr = buf.readUInt32LE(24);
  const dataOffset = 44;
  const dataLen = buf.readUInt32LE(40);
  const sampleCount = Math.floor(dataLen / 2);
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = buf.readInt16LE(dataOffset + i * 2) / 32768;
  }
  return { sampleRate: sr, samples };
}

function runWorkletOnFloat32(noiseMode, inputSamples, sr = 16000) {
  const { Processor, output } = loadWorkletProcessor(sr);
  const capture = new Processor();
  capture.port.onmessage({ data: { type: 'config', noiseMode } });
  const blockSize = 1024;
  const blocks = [];
  const gains = [];
  for (let offset = 0; offset < inputSamples.length; offset += blockSize) {
    const end = Math.min(inputSamples.length, offset + blockSize);
    const frame = inputSamples.subarray(offset, end);
    capture.process([[frame]]);
    gains.push(capture.ffCurrentGain ?? capture.currentGain ?? 1);
  }
  capture.port.onmessage({ data: 'flush' });
  let total = 0;
  for (const pkt of output) {
    if (!pkt.audio) continue;
    const chunk = new Int16Array(pkt.audio);
    blocks.push(chunk);
    total += chunk.length;
  }
  const merged = new Int16Array(total);
  let pos = 0;
  for (const b of blocks) {
    merged.set(b, pos);
    pos += b.length;
  }
  return { pcm: merged, capture, gains };
}

function runVadOnInt16(samples, sr = 16000) {
  const utterances = [];
  const vad = new VadSegmenter({ sampleRate: sr, onUtterance: u => utterances.push(u) });
  const pcmBuf = int16ToBuffer(samples);
  for (let offset = 0; offset < pcmBuf.byteLength; offset += 2048) {
    vad.push(pcmBuf.subarray(offset, Math.min(pcmBuf.byteLength, offset + 2048)));
  }
  vad.flush();
  return utterances;
}

function peakAbsInt16(samples, startSample = 0, endSample = samples.length) {
  let maxAbs = 0;
  for (let i = Math.max(0, startSample); i < Math.min(samples.length, endSample); i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) maxAbs = a;
  }
  return maxAbs;
}

function maxNormalizedCrossCorr(refSamples, outInt16, maxLag = 256) {
  let best = -1;
  const start = Math.floor(refSamples.length * 0.35);
  const end = Math.floor(refSamples.length * 0.80);
  for (let lag = 0; lag <= maxLag; lag++) {
    let dot = 0;
    let eRef = 0;
    let eOut = 0;
    for (let i = start; i < end && i + lag < outInt16.length; i++) {
      const r = refSamples[i];
      const o = outInt16[i + lag] / 32768;
      dot += r * o;
      eRef += r * r;
      eOut += o * o;
    }
    const denom = Math.sqrt(eRef * eOut);
    if (denom > 0) {
      const corr = dot / denom;
      if (corr > best) best = corr;
    }
  }
  return best;
}

function int16SliceRms(samples, startSec, endSec, sr = 16000) {
  const s0 = Math.max(0, Math.floor(startSec * sr));
  const s1 = Math.min(samples.length, Math.floor(endSec * sr));
  let e = 0;
  for (let i = s0; i < s1; i++) {
    const n = samples[i] / 32768;
    e += n * n;
  }
  return s1 > s0 ? Math.sqrt(e / (s1 - s0)) : 0;
}

function int16ToBuffer(samples) {
  const buf = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], i * 2);
  return buf;
}

test('PolyglotAudioDSP far-field disables noiseSuppression and builds presence-boosted chain without compressor', () => {
  const constraints = PolyglotAudioDSP.getMediaConstraints('default', 'far-field');
  assert.equal(constraints.noiseSuppression, false);
  assert.equal(constraints.echoCancellation, false);
  assert.equal(constraints.autoGainControl, true);

  const created = [];
  const mockCtx = {
    createBiquadFilter: () => {
      const node = { kind: 'biquad', type: '', frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0 }, connect() {}, disconnect() {} };
      created.push(node);
      return node;
    },
    createDynamicsCompressor: () => { throw new Error('far-field must not insert DynamicsCompressor before worklet AGC'); },
  };
  const src = { connect() {}, disconnect() {} };
  const chain = PolyglotAudioDSP.createVoiceChain(mockCtx, src, 'far-field');
  assert.equal(created.length, 3);
  assert.equal(created[0].type, 'highpass');
  assert.equal(created[0].frequency.value, 110);
  assert.equal(created[1].type, 'peaking');
  assert.equal(created[1].frequency.value, 2600);
  assert.equal(created[1].gain.value, 4.5);
  assert.equal(created[2].type, 'lowpass');
  assert.equal(created[2].frequency.value, 7200);
  assert.equal(chain.outputNode, created[2]);
});

test('far-field Gate 1: natural multi-speaker Scrum 261223 room boost and VadSegmenter capture', () => {
  const meta = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'fixtures/scrum-261223-farfield.json'), 'utf8'));
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');
  assert.equal(sr, 16000);
  const [sil0, sil1] = meta.silenceRangeSec;
  const [sp0, sp1] = meta.speechRangeSec;

  const vfNat = runWorkletOnFloat32('voice-focus', samples, sr);
  const rawNat = runWorkletOnFloat32('raw-dialogue', samples, sr);
  const ffNat = runWorkletOnFloat32('far-field', samples, sr);
  const vfNatRms = int16SliceRms(vfNat.pcm, sp0, sp1, sr);
  const rawNatRms = int16SliceRms(rawNat.pcm, sp0, sp1, sr);
  const ffNatRms = int16SliceRms(ffNat.pcm, sp0, sp1, sr);
  const ffNatSilRms = int16SliceRms(ffNat.pcm, sil0, sil1, sr);

  assert.ok(ffNatRms >= 0.04, `expected natural far-field speech RMS >= 0.04, got ${ffNatRms.toFixed(5)}`);
  assert.ok(ffNatRms >= rawNatRms * 5.0, `expected natural far-field >= raw*5.0 (+14 dB), got ff=${ffNatRms.toFixed(5)} raw=${rawNatRms.toFixed(5)}`);
  assert.ok(ffNatRms >= vfNatRms * 8.0, `expected natural far-field >= voice-focus*8.0 (+18 dB), got ff=${ffNatRms.toFixed(5)} vf=${vfNatRms.toFixed(5)}`);
  assert.ok(ffNatSilRms < 0.003, `expected preceding 2s office silence < 0.003, got ${ffNatSilRms.toFixed(5)}`);
  assert.ok(runVadOnInt16(ffNat.pcm, sr).length >= 1, 'expected far-field output to trigger VadSegmenter');

  // Multi-speaker (3 distinct real Korean speakers from Scrum 261223).
  const msMeta = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'fixtures/scrum-261223-multispeaker.json'), 'utf8'));
  const ms = loadWavFixture('fixtures/scrum-261223-multispeaker.wav');
  const msRaw = runWorkletOnFloat32('raw-dialogue', ms.samples, sr);
  const msFf = runWorkletOnFloat32('far-field', ms.samples, sr);
  assert.equal(msMeta.speakers.length, 3);
  for (const spk of msMeta.speakers) {
    const [a, b] = spk.rangeSec;
    const rawRms = int16SliceRms(msRaw.pcm, a, b, sr);
    const ffRms = int16SliceRms(msFf.pcm, a, b, sr);
    assert.ok(ffRms >= 0.04, `expected speaker ${spk.id} far-field RMS >= 0.04, got ${ffRms.toFixed(5)}`);
    assert.ok(ffRms >= rawRms * 3.0, `expected speaker ${spk.id} far-field >= raw*3.0 (+9.5 dB), got ff=${ffRms.toFixed(5)} raw=${rawRms.toFixed(5)}`);
  }
});

test('far-field Gate 2: realistic low-SNR (-10 dB over 100% room noise) and multi-tap reverberant speech', () => {
  const meta = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'fixtures/scrum-261223-farfield.json'), 'utf8'));
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');
  const realSil = samples.subarray(0, Math.floor(2 * sr));
  const activeStart = Math.floor((meta.activeSpeechRangeSec?.[0] ?? 2.4) * sr);
  const activeSpeech = samples.subarray(activeStart);

  // 1. Low-SNR: speech-only attenuated -10 dB (0.316x) mixed over 100% unattenuated office room noise.
  const lowSnr = new Float32Array(realSil.length + activeSpeech.length);
  lowSnr.set(realSil, 0);
  for (let i = 0; i < activeSpeech.length; i++) {
    lowSnr[realSil.length + i] = realSil[i % realSil.length] + activeSpeech[i] * 0.316;
  }
  const lowVf = runWorkletOnFloat32('voice-focus', lowSnr, sr);
  const lowRaw = runWorkletOnFloat32('raw-dialogue', lowSnr, sr);
  const lowFf = runWorkletOnFloat32('far-field', lowSnr, sr);
  const spEndSec = lowSnr.length / sr;
  const lowVfRms = int16SliceRms(lowVf.pcm, 2.0, spEndSec, sr);
  const lowRawRms = int16SliceRms(lowRaw.pcm, 2.0, spEndSec, sr);
  const lowFfRms = int16SliceRms(lowFf.pcm, 2.0, spEndSec, sr);
  const lowFfSilRms = int16SliceRms(lowFf.pcm, 0.0, 2.0, sr);

  assert.ok(lowFfRms >= lowRawRms * 4.0, `expected low-SNR far-field >= raw*4.0 (+12 dB), got ff=${lowFfRms.toFixed(5)} raw=${lowRawRms.toFixed(5)}`);
  assert.ok(lowFfRms >= lowVfRms * 6.0, `expected low-SNR far-field >= voice-focus*6.0, got ff=${lowFfRms.toFixed(5)} vf=${lowVfRms.toFixed(5)}`);
  assert.ok(lowFfSilRms < 0.003, `expected low-SNR silence < 0.003, got ${lowFfSilRms.toFixed(5)}`);
  assert.ok(runVadOnInt16(lowFf.pcm, sr).length >= 1, 'expected low-SNR far-field output to trigger VadSegmenter');

  // 2. Reverberant room: 6-tap decaying reflections (RT60 ~0.5s) mixed over 100% real office noise.
  const rev = new Float32Array(realSil.length + activeSpeech.length);
  rev.set(realSil, 0);
  const taps = [[0, 1.0], [190, 0.45], [410, 0.32], [790, 0.22], [1310, 0.14], [2100, 0.08]];
  for (let i = 0; i < activeSpeech.length; i++) {
    let s = realSil[i % realSil.length];
    for (const [d, g] of taps) {
      if (i >= d) s += activeSpeech[i - d] * g * 0.5;
    }
    rev[realSil.length + i] = s;
  }
  const revRaw = runWorkletOnFloat32('raw-dialogue', rev, sr);
  const revFf = runWorkletOnFloat32('far-field', rev, sr);
  const revRawRms = int16SliceRms(revRaw.pcm, 2.0, rev.length / sr, sr);
  const revFfRms = int16SliceRms(revFf.pcm, 2.0, rev.length / sr, sr);
  assert.ok(revFfRms >= revRawRms * 4.0, `expected reverberant far-field >= raw*4.0 (+12 dB), got ff=${revFfRms.toFixed(5)} raw=${revRawRms.toFixed(5)}`);
  assert.ok(runVadOnInt16(revFf.pcm, sr).length >= 1, 'expected reverberant far-field output to trigger VadSegmenter');
});

test('far-field Gate 3: near-speaker to far-speaker handoff recovers immediately without cutting distant voice', () => {
  const meta = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'fixtures/scrum-261223-farfield.json'), 'utf8'));
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');
  const realSil = samples.subarray(0, Math.floor(2 * sr));
  const activeStart = Math.floor((meta.activeSpeechRangeSec?.[0] ?? 2.4) * sr);
  const activeSpeech = samples.subarray(activeStart);

  // [2.0s real silence] + [2.0s loud close speaker (12x)] + [0.4s real silence] + [3.5s quiet far speaker (1x)]
  const handoff = new Float32Array(Math.floor(7.9 * sr));
  handoff.set(realSil, 0);
  for (let i = 0; i < 2 * sr; i++) {
    handoff[2 * sr + i] = Math.max(-0.9, Math.min(0.9, activeSpeech[i] * 12));
  }
  handoff.set(realSil.subarray(0, Math.floor(0.4 * sr)), 4 * sr);
  handoff.set(activeSpeech.subarray(0, Math.floor(3.5 * sr)), Math.floor(4.4 * sr));

  const hoRaw = runWorkletOnFloat32('raw-dialogue', handoff, sr);
  const hoFf = runWorkletOnFloat32('far-field', handoff, sr);

  const openRawRms = int16SliceRms(hoRaw.pcm, 4.4, 4.9, sr);
  const openFfRms = int16SliceRms(hoFf.pcm, 4.4, 4.9, sr);
  const fullRawRms = int16SliceRms(hoRaw.pcm, 4.4, 7.9, sr);
  const fullFfRms = int16SliceRms(hoFf.pcm, 4.4, 7.9, sr);

  assert.ok(openFfRms >= openRawRms * 2.5, `expected first 0.5s after handoff >= raw*2.5 (+8 dB), got ff=${openFfRms.toFixed(5)} raw=${openRawRms.toFixed(5)}`);
  assert.ok(fullFfRms >= fullRawRms * 5.0, `expected full 3.5s after handoff >= raw*5.0 (+14 dB), got ff=${fullFfRms.toFixed(5)} raw=${fullRawRms.toFixed(5)}`);
  assert.ok(fullFfRms >= 0.04, `expected full 3.5s after handoff RMS >= 0.04, got ${fullFfRms.toFixed(5)}`);
});

test('far-field Gate 4: rejects keyboard/mouse clicks, 6s real office silence, and HVAC hum', () => {
  const meta = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, 'fixtures/scrum-261223-farfield.json'), 'utf8'));
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');

  // 1. Real 6s office silence.
  const silLen = Math.floor((meta.silenceRangeSec[1] - meta.silenceRangeSec[0]) * sr);
  const realSilence = new Float32Array(silLen * 3);
  for (let r = 0; r < 3; r++) realSilence.set(samples.subarray(0, silLen), r * silLen);

  const silOut = runWorkletOnFloat32('far-field', realSilence, sr);
  const outSilRms = int16SliceRms(silOut.pcm, 0.5, 5.5, sr);
  assert.ok(outSilRms < 0.003, `expected room silence RMS < 0.003, got ${outSilRms.toFixed(5)}`);
  assert.ok(outSilRms / meta.silenceRms < 1.2, `expected silence ratio < 1.2 (strictly no noise pumping), got ${(outSilRms / meta.silenceRms).toFixed(3)}`);
  assert.equal(runVadOnInt16(silOut.pcm, sr).length, 0, 'pure real office silence must produce 0 false utterances');

  // 2. Steady synthetic 80 Hz + 200 Hz HVAC hum (4 seconds).
  const hum = new Float32Array(sr * 4);
  for (let i = 0; i < hum.length; i++) {
    const t = i / sr;
    hum[i] = 0.05 * Math.sin(2 * Math.PI * 80 * t) + 0.05 * Math.sin(2 * Math.PI * 200 * t);
  }
  const humOut = runWorkletOnFloat32('far-field', hum, sr);
  assert.equal(runVadOnInt16(humOut.pcm, sr).length, 0, 'steady HVAC hum must produce 0 false utterances');

  // 3. Keyboard/mouse click transients (30 ms decaying broadband impulses every 0.6s over 5s real silence).
  const clicks = new Float32Array(sr * 5);
  for (let i = 0; i < clicks.length; i++) clicks[i] = samples[i % silLen];
  for (let t = 1.0; t < 4.5; t += 0.6) {
    const idx = Math.floor(t * sr);
    for (let k = 0; k < Math.floor(0.03 * sr); k++) {
      clicks[idx + k] += 0.08 * Math.exp(-k / 80) * (((k * 1103515245) % 1000) / 500 - 1);
    }
  }
  const clkRaw = runWorkletOnFloat32('raw-dialogue', clicks, sr);
  const clkFf = runWorkletOnFloat32('far-field', clicks, sr);
  const rawPeak = peakAbsInt16(clkRaw.pcm, sr, clkRaw.pcm.length);
  const ffPeak = peakAbsInt16(clkFf.pcm, sr, clkFf.pcm.length);
  const maxGainAfterWarmup = Math.max(...clkFf.gains.slice(16));
  assert.ok(ffPeak <= rawPeak * 1.25, `expected click peak <= raw*1.25, got ff=${ffPeak} raw=${rawPeak}`);
  assert.ok(maxGainAfterWarmup < 2.0, `expected click maxGain < 2.0 after warmup, got ${maxGainAfterWarmup.toFixed(2)}`);
  assert.equal(runVadOnInt16(clkFf.pcm, sr).length, 0, 'keyboard/mouse clicks must produce 0 false utterances');
});

test('far-field Gate 5: boosts short quiet distant reply (350 ms) and triggers VadSegmenter', () => {
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');
  const realSil = samples.subarray(0, Math.floor(2 * sr));
  const reply = samples.subarray(Math.floor(2.6 * sr), Math.floor(2.95 * sr));
  const scene = new Float32Array(realSil.length + reply.length + sr);
  scene.set(realSil, 0);
  scene.set(reply, realSil.length);
  scene.set(realSil.subarray(0, sr), realSil.length + reply.length);

  const raw = runWorkletOnFloat32('raw-dialogue', scene, sr);
  const ff = runWorkletOnFloat32('far-field', scene, sr);
  const rawRms = int16SliceRms(raw.pcm, 2.0, 2.35, sr);
  const ffRms = int16SliceRms(ff.pcm, 2.0, 2.35, sr);
  assert.ok(ffRms >= rawRms * 3.0, `expected 350 ms reply >= raw*3.0 (+9.5 dB), got ff=${ffRms.toFixed(5)} raw=${rawRms.toFixed(5)}`);
  assert.ok(runVadOnInt16(ff.pcm, sr).length >= 1, 'expected 350 ms distant reply to trigger VadSegmenter');
});

test('far-field Gate 6: soft-limits sudden close-speaker burst and preserves harmonic waveform fidelity', () => {
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');
  const burstLen = Math.round(sr * 0.5);
  const combined = new Float32Array(samples.length + burstLen);
  for (let i = 0; i < samples.length; i++) combined[i] = samples[i] * 0.125;
  for (let i = 0; i < burstLen; i++) {
    combined[samples.length + i] = 0.8 * Math.sin((2 * Math.PI * 1000 * i) / sr);
  }

  const { pcm, capture } = runWorkletOnFloat32('far-field', combined, sr);
  const burstPeak = peakAbsInt16(pcm, samples.length, pcm.length);
  assert.ok(burstPeak < 32600, `expected soft limiter to prevent clipping (<32600), got maxAbs=${burstPeak}`);
  assert.ok(capture.ffAgcGain < 1.5, `expected AGC gain to duck <1.5 after close-speaker burst, got ${capture.ffAgcGain.toFixed(3)}`);

  // Clean steady harmonic speech surrogate (500 Hz + 1200 Hz, 1.5s).
  const tone = new Float32Array(Math.floor(1.5 * sr));
  for (let i = 0; i < tone.length; i++) {
    const t = i / sr;
    tone[i] = 0.025 * Math.sin(2 * Math.PI * 500 * t) + 0.015 * Math.sin(2 * Math.PI * 1200 * t);
  }
  const toneFf = runWorkletOnFloat32('far-field', tone, sr);
  const tonePeak = peakAbsInt16(toneFf.pcm);
  const corr = maxNormalizedCrossCorr(tone, toneFf.pcm, 256);
  assert.ok(tonePeak < 32600, `expected harmonic tone peak < 32600, got ${tonePeak}`);
  assert.ok(corr >= 0.85, `expected harmonic waveform cross-correlation >= 0.85, got ${corr.toFixed(4)}`);
});

test('far-field un-latches steady broadband room noise step-up without pumping to saturation', () => {
  const sr = 16000;
  const totalSec = 8;
  const input = new Float32Array(sr * totalSec);
  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let i = 0; i < input.length; i++) {
    // 0..2s quiet floor (-58 dB), 2..8s steady elevated room/fan noise (~-32 dB).
    const amp = i < 2 * sr ? 0.0022 : 0.044;
    input[i] = nextRand() * amp;
  }
  const { pcm } = runWorkletOnFloat32('far-field', input, sr);
  const tailRms = int16SliceRms(pcm, 6.2, 7.9, sr);
  assert.ok(tailRms < 0.04, `expected far-field to un-latch steady broadband room noise (<0.04 RMS), got ${tailRms.toFixed(4)}`);
});

test('worklet emits parallel un-boosted rawAudio tap in far-field and voice-focus modes', () => {
  for (const mode of ['far-field', 'voice-focus']) {
    const { Processor, output } = loadWorkletProcessor(16000);
    const capture = new Processor();
    capture.port.onmessage({ data: { type: 'config', noiseMode: mode } });
    const frame = new Float32Array(2048);
    for (let i = 0; i < frame.length; i++) {
      frame[i] = 0.02 * Math.sin((2 * Math.PI * 600 * i) / 16000);
    }
    capture.process([[frame]]);
    capture.port.onmessage({ data: 'flush' });
    const packets = output.filter(p => p.audio);
    assert.ok(packets.length >= 1, `expected packets for ${mode}`);
    for (const pkt of packets) {
      assert.ok(pkt.rawAudio instanceof ArrayBuffer, `expected rawAudio buffer in ${mode}`);
      assert.equal(pkt.rawAudio.byteLength, pkt.audio.byteLength);
    }
    const rawInt16 = new Int16Array(packets[0].rawAudio);
    const rawRms = rmsOfInt16(rawInt16);
    assert.ok(rawRms > 0.01 && rawRms < 0.02, `expected rawAudio RMS near input ~0.014 in ${mode}, got ${rawRms.toFixed(4)}`);
  }
});
