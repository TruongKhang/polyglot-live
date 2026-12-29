import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_POLISH_MODEL,
  DEFAULT_GEMINI_MODEL,
  TRANSLATION_FALLBACK_MODELS,
  ModelHealthTracker,
  LANGUAGES,
  translate,
  transcribeAudioOffline,
  summarizeConversation,
} from '../core/core.mjs';
import { SpeechSession } from '../core/speech.mjs';
import { PcmGateCore } from '../core/audio-worklet.mjs';
import {
  computeCer,
  computeAlignmentStats,
  computeTurnCoverage,
  computeSttCompletenessScore,
  computeCodeSwitchPreservation,
  scoreCer,
  scoreLinear,
  computeCharNgramF1,
  computeTermRecall,
  countPrefixChurn,
  computeDiarizationTurnF1,
  computeTimestampMae,
  computeForeignContaminationRate,
} from './scoring.mjs';
import { discoverLiveTracks } from './cases.mjs';

const MIME_BY_EXT = {
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
};

function guessMimeType(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'audio/wav';
}

function parseWavInfo(bytes) {
  if (!bytes || bytes.byteLength < 44) return { sampleRate: 16000, dataOffset: 0, dataSize: 0, durationSec: 0, isWav: false };
  const tag = off => String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return { sampleRate: 16000, dataOffset: 0, dataSize: 0, durationSec: 0, isWav: false };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sampleRate = 16000;
  let byteRate = 0;
  let dataOffset = 44;
  let dataSize = 0;
  let pos = 12;
  while (pos + 8 <= bytes.byteLength) {
    const id = tag(pos);
    const sz = view.getUint32(pos + 4, true);
    if (id === 'fmt ' && sz >= 16 && pos + 24 <= bytes.byteLength) {
      sampleRate = view.getUint32(pos + 12, true) || 16000;
      byteRate = view.getUint32(pos + 16, true);
    } else if (id === 'data') {
      dataOffset = pos + 8;
      dataSize = Math.min(sz, Math.max(0, bytes.byteLength - dataOffset));
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  const durationSec = byteRate > 0 ? Number((dataSize / byteRate).toFixed(2)) : 0;
  return { sampleRate, dataOffset, dataSize, durationSec, isWav: true };
}

function parseJsonSafe(raw) {
  const cleaned = String(raw || '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  try { return JSON.parse(cleaned); } catch {
    const s = cleaned.indexOf('{');
    const e = cleaned.lastIndexOf('}');
    if (s !== -1 && e > s) {
      try { return JSON.parse(cleaned.slice(s, e + 1)); } catch { return null; }
    }
    return null;
  }
}

async function callGeminiJsonJudge({
  systemPrompt,
  userText,
  key,
  model = DEFAULT_POLISH_MODEL,
  fallbackModels = [DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'],
  modelHealth = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000,
}) {
  const candidates = modelHealth
    ? modelHealth.orderModels([model, ...fallbackModels])
    : [...new Set([model, ...fallbackModels].filter(Boolean))];
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const attemptModel = candidates[i];
    try {
      const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(attemptModel)}:generateContent`, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userText }] }],
          generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 1024 },
        }),
      });
      if (!res.ok) {
        const err = new Error(`Judge HTTP ${res.status}`);
        err.status = res.status;
        if (res.status === 404) err.modelUnavailable = true;
        else if (res.status === 429) err.rateLimited = true;
        throw err;
      }
      const payload = await res.json();
      const text = (payload?.candidates?.[0]?.content?.parts || [])
        .filter(p => typeof p?.text === 'string' && !p.thought)
        .map(p => p.text)
        .join('')
        .trim();
      modelHealth?.markSuccess(attemptModel);
      return parseJsonSafe(text);
    } catch (err) {
      lastErr = err;
      modelHealth?.markFailure(attemptModel, err);
    }
  }
  throw lastErr || new Error('Judge failed.');
}

const sleep = ms => (ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve());

export async function evaluateLiveStreamTrack({
  track,
  key,
  target = 'en',
  model = DEFAULT_POLISH_MODEL,
  noiseMode = '',
  runThroughWorklet = false,
  pace = 1.0,
  waitAfterStopMs = 2500,
  fetchImpl = globalThis.fetch,
  WebSocketImpl,
}) {
  const bytes = new Uint8Array(fs.readFileSync(track.wavPath));
  const info = parseWavInfo(bytes);
  if (!info.isWav || info.dataSize <= 0) {
    return {
      skipped: true,
      reason: 'Non-WAV file cannot be streamed directly as PCM16',
      streamScore: 0,
      sttScore: 0,
      segments: [],
    };
  }
  const pcm = bytes.subarray(info.dataOffset, info.dataOffset + info.dataSize);
  const durationSec = Number(track.durationSec) > 0 ? Number(track.durationSec) : info.durationSec;
  const firstSpeechSec = Number(track.turns?.[0]?.start ?? track.noiseIntroSec ?? 0);
  const source = track.source || 'ko';
  const effectiveNoiseMode = noiseMode || (track.id.includes('scrum') ? 'far-field' : 'voice-focus');
  const gateCore = (runThroughWorklet || noiseMode === 'far-field' || noiseMode === 'voice-focus')
    ? new PcmGateCore({ sampleRate: info.sampleRate, noiseMode: effectiveNoiseMode })
    : null;

  const segMap = new Map();
  const prevTrans = new Map();
  let churnCount = 0;
  let updateCount = 0;
  let firstCaptionAt = null;
  let firstTransAt = null;
  let startedAt = 0;

  const session = new SpeechSession(
    {
      sttProvider: 'gemini-live',
      source,
      target,
      model: DEFAULT_GEMINI_MODEL,
      polishModel: model,
      noiseMode: effectiveNoiseMode,
      liveInterval: 1500,
    },
    { gemini: key },
    event => {
      const now = Date.now();
      if (event.type === 'segment' && event.segment?.text?.trim()) {
        if (firstCaptionAt === null) firstCaptionAt = now;
        const prev = segMap.get(event.segment.id) || {};
        segMap.set(event.segment.id, { ...prev, ...event.segment });
      } else if (event.type === 'segment-remove' && event.id) {
        segMap.delete(event.id);
      } else if ((event.type === 'translation' || event.type === 'translation-refine') && event.id) {
        if (firstTransAt === null && event.text?.trim()) firstTransAt = now;
        const prev = prevTrans.get(event.id) || '';
        if (prev && event.text) {
          churnCount += countPrefixChurn(prev, event.text);
          updateCount++;
        }
        prevTrans.set(event.id, event.text || '');
        const existing = segMap.get(event.id);
        if (existing) {
          existing.translation = event.text || existing.translation || '';
          existing.done = Boolean(event.done ?? existing.done);
        }
      }
    },
    { fetchImpl, ...(WebSocketImpl ? { WebSocketImpl } : {}) },
  );

  try {
    await session.start(info.sampleRate, 0);
    startedAt = Date.now();
    const packetBytes = 2048;
    const packetDelayMs = pace === Infinity ? 0 : Math.max(0, Math.round(64 / Math.max(0.1, pace)));
    for (let off = 0; off < pcm.byteLength; off += packetBytes) {
      const slice = pcm.subarray(off, Math.min(pcm.byteLength, off + packetBytes));
      if (gateCore) {
        const sampleCount = Math.floor(slice.byteLength / 2);
        const dv = new DataView(slice.buffer, slice.byteOffset, sampleCount * 2);
        const f32 = new Float32Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) f32[i] = dv.getInt16(i * 2, true) / 32768;
        const packets = gateCore.process(f32);
        for (const pkt of packets) {
          if (pkt?.audio?.byteLength) session.audio(pkt.audio);
        }
      } else {
        session.audio(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength));
      }
      if (packetDelayMs > 0) await sleep(packetDelayMs);
    }
    if (gateCore) {
      const tail = gateCore.flush();
      if (tail?.audio?.byteLength) session.audio(tail.audio);
    }
    session.stop();
    if (waitAfterStopMs > 0) await sleep(waitAfterStopMs);
  } finally {
    session.dispose();
  }

  const segments = [...segMap.values()].filter(s => s.final !== false && s.text?.trim());
  const fullText = segments.map(s => s.text.trim()).join(' ').trim();
  const stt = computeSttCompletenessScore({
    hypothesis: fullText,
    reference: track.groundTruth || '',
    segments,
    turns: track.turns || [],
    source,
  });
  const liveCer = stt.cer;
  const liveAsrScore = stt.verbatimAccuracy;
  const livePurityScore = stt.purityScore;

  const speechOnsetOffsetMs = Math.round(firstSpeechSec * 1000);
  const ttftMs = firstCaptionAt !== null ? Math.max(0, firstCaptionAt - startedAt - speechOnsetOffsetMs) : 10000;
  const transLagMs = firstTransAt !== null ? Math.max(0, firstTransAt - startedAt - speechOnsetOffsetMs) : 12000;
  const ttftScore = scoreLinear(ttftMs, 6000, 1200);
  const transLagScore = scoreLinear(transLagMs, 8000, 1500);
  const prefixChurnRate = updateCount > 0 ? Number((churnCount / updateCount).toFixed(4)) : 0;
  const stabilityScore = Number(((1 - Math.min(1, prefixChurnRate)) * 100).toFixed(2));
  const avgWords = segments.length > 0 ? fullText.split(/\s+/).filter(Boolean).length / segments.length : 0;
  const cohesionScore = segments.length === 0 ? 0 : scoreLinear(avgWords, 2, 14);

  const streamScore = Number((
    stt.score * 0.65
    + ttftScore * 0.12
    + transLagScore * 0.08
    + stabilityScore * 0.08
    + cohesionScore * 0.07
  ).toFixed(2));

  return {
    skipped: false,
    usedWorklet: Boolean(gateCore),
    sttScore: stt.score,
    contentRecall: stt.contentRecall,
    deletionRate: stt.deletionRate,
    insertionRate: stt.insertionRate,
    turnCoverage: stt.turnCoverage,
    coveredTurns: stt.coveredTurns,
    totalTurns: stt.totalTurns,
    missedTurns: stt.missedTurns,
    sttCapped: stt.capped,
    liveCer,
    liveAsrScore,
    livePurityScore,
    ttftMs,
    ttftScore,
    transLagMs,
    transLagScore,
    prefixChurnRate,
    stabilityScore,
    cohesionScore,
    streamScore,
    segmentCount: segments.length,
    segments,
    durationSec,
  };
}

export async function evaluateOfflineTrack({
  track,
  key,
  target = 'en',
  model = DEFAULT_POLISH_MODEL,
  fallbackModels = [DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'],
  modelHealth = null,
  fetchImpl = globalThis.fetch,
}) {
  const bytes = new Uint8Array(fs.readFileSync(track.wavPath));
  const mimeType = guessMimeType(track.wavPath);
  const wavInfo = parseWavInfo(bytes);
  const durationSec = Number(track.durationSec) > 0 ? Number(track.durationSec) : wavInfo.durationSec;
  const source = track.source || 'ko';

  const t0 = Date.now();
  const offline = await transcribeAudioOffline({
    audioBytes: bytes,
    mimeType,
    source,
    target,
    model,
    fallbackModels,
    modelHealth,
    timeoutMs: durationSec > 0 && durationSec <= 30 ? 30000 : 75000,
    key,
    fetchImpl,
  });
  const refineMs = Date.now() - t0;
  const segments = offline.segments || [];
  const fullText = segments.map(s => s.text || '').join(' ').trim();

  const stt = computeSttCompletenessScore({
    hypothesis: fullText,
    reference: track.groundTruth || '',
    segments,
    turns: track.turns || [],
    source,
  });
  const cer = stt.cer;
  const offlineAsrScore = stt.verbatimAccuracy;
  const purity = computeForeignContaminationRate(fullText, source);
  const diar = computeDiarizationTurnF1(segments, track.turns || []);
  const ts = computeTimestampMae(segments, track.turns || [], durationSec);

  const noiseIntroSec = Number(track.noiseIntroSec) || 0;
  let introFalseSpeechSec = 0;
  if (noiseIntroSec > 0) {
    for (const seg of segments) {
      const st = Number(seg.start) || 0;
      const en = Number(seg.end) || 0;
      if (st < noiseIntroSec - 0.3) {
        introFalseSpeechSec += Math.max(0, Math.min(en, noiseIntroSec - 0.3) - st);
      }
    }
    introFalseSpeechSec = Number(introFalseSpeechSec.toFixed(2));
  }
  const introRejectionScore = Number(Math.max(0, 100 - introFalseSpeechSec * 30).toFixed(2));
  const rtf = Number(((refineMs / 1000) / Math.max(1, durationSec || 1)).toFixed(3));
  const rtfScore = scoreLinear(rtf, 2.0, 0.25);

  const offlineScore = Number((
    stt.score * 0.55
    + diar.score * 0.15
    + ts.score * 0.10
    + introRejectionScore * 0.10
    + rtfScore * 0.10
  ).toFixed(2));

  return {
    durationSec,
    segments,
    fullText,
    sttScore: stt.score,
    contentRecall: stt.contentRecall,
    deletionRate: stt.deletionRate,
    insertionRate: stt.insertionRate,
    turnCoverage: stt.turnCoverage,
    coveredTurns: stt.coveredTurns,
    totalTurns: stt.totalTurns,
    missedTurns: stt.missedTurns,
    sttCapped: stt.capped,
    cer,
    offlineAsrScore,
    purityScore: purity.cleanScore,
    contaminationMarkers: purity.markers,
    diarizationScore: diar.score,
    diarizationTurnF1: diar.turnF1,
    detectedSpeakers: diar.detectedSpeakers,
    expectedSpeakers: diar.expectedSpeakers || Number(track.expectedSpeakers) || 1,
    timestampScore: ts.score,
    timestampMaeSec: ts.maeSec,
    introFalseSpeechSec,
    introRejectionScore,
    rtf,
    rtfScore,
    refineMs,
    modelUsed: offline.modelUsed,
    offlineScore,
  };
}

export async function evaluateTranslationQuality({
  segments,
  track,
  source = 'ko',
  target = 'en',
  key,
  model = DEFAULT_POLISH_MODEL,
  modelHealth = null,
  fetchImpl = globalThis.fetch,
  useJudge = true,
}) {
  if (!segments.length) {
    return {
      score: 0,
      segmentCoverage: 0,
      completeness: 0,
      charNgramF1: 0,
      termRecall: 0,
      codeSwitchScore: 0,
      lexicalScore: 0,
      judgeScore: null,
      judgeDetail: null,
    };
  }
  const joinedSource = segments.map(s => s.text || '').join(' ').trim();
  const joinedTrans = segments.map(s => s.translation || '').join(' ').trim();
  const completedCount = segments.filter(s => String(s.translation || '').trim().length > 0 && s.done !== false).length;
  const segmentCoverage = Number(((completedCount / segments.length) * 100).toFixed(2));
  const completeness = segmentCoverage;

  const hasRef = Boolean(track.referenceTranslation && track.referenceTranslation.trim());
  const charNgramF1 = hasRef ? computeCharNgramF1(joinedTrans, track.referenceTranslation, 4) : segmentCoverage;
  const termRecall = track.keyTerms?.length ? computeTermRecall(joinedTrans, track.keyTerms) : segmentCoverage;
  const codeSwitchScore = computeCodeSwitchPreservation(segments, track.turns || [], target);
  const lexicalScore = Number((0.65 * charNgramF1 + 0.35 * termRecall).toFixed(2));

  let judgeScore = null;
  let judgeDetail = null;
  if (useJudge && joinedTrans && target !== source) {
    try {
      const targetName = LANGUAGES[target] || target;
      const sourceName = LANGUAGES[source] || source;
      const parsed = await callGeminiJsonJudge({
        systemPrompt: `You are a strict bilingual translation evaluator. Score the candidate ${targetName} translation of a ${sourceName} conversation on a 0-10 integer scale for: "adequacy" (meaning preserved), "fluency" (natural ${targetName}), "terminology" (names/domain terms accurate), "noHallucination" (nothing invented). Respond strictly as JSON: {"adequacy":8,"fluency":8,"terminology":8,"noHallucination":10,"note":"brief"}`,
        userText: JSON.stringify({
          sourceTranscript: joinedSource,
          goldReference: track.referenceTranslation || '',
          keyTerms: track.keyTerms || [],
          candidateTranslation: joinedTrans,
        }),
        key,
        model,
        modelHealth,
        fetchImpl,
      });
      if (parsed && Number.isFinite(parsed.adequacy)) {
        const clamped = v => Math.max(0, Math.min(10, Number(v) || 0));
        const a = clamped(parsed.adequacy);
        const f = clamped(parsed.fluency);
        const t = clamped(parsed.terminology);
        const nh = clamped(parsed.noHallucination);
        judgeScore = Number((((a + f + t + nh) / 40) * 100).toFixed(2));
        judgeDetail = { adequacy: a, fluency: f, terminology: t, noHallucination: nh, note: String(parsed.note || '').slice(0, 200) };
      }
    } catch {
      judgeScore = null;
    }
  }

  const semanticScore = judgeScore !== null
    ? Number((0.40 * charNgramF1 + 0.60 * judgeScore).toFixed(2))
    : charNgramF1;
  const score = Number((0.25 * segmentCoverage + 0.30 * termRecall + 0.30 * semanticScore + 0.15 * codeSwitchScore).toFixed(2));
  return { score, segmentCoverage, completeness, charNgramF1, termRecall, codeSwitchScore, lexicalScore, judgeScore, judgeDetail };
}

export async function evaluateIsolatedTranslation({
  track,
  source = 'ko',
  target = 'en',
  key,
  model = DEFAULT_GEMINI_MODEL,
  modelHealth = null,
  fetchImpl = globalThis.fetch,
  useJudge = true,
}) {
  const goldTurns = (Array.isArray(track?.turns) ? track.turns : [])
    .filter(t => String(t?.text || '').trim().length > 0)
    .map((t, idx) => ({
      id: `gold-${idx + 1}`,
      start: Number(t.start) || 0,
      end: Number(t.end) || 0,
      speaker: idx,
      text: String(t.text).trim(),
    }));
  const inputs = goldTurns.length > 0
    ? goldTurns
    : (String(track?.groundTruth || '').trim()
      ? [{ id: 'gold-1', start: 0, end: Number(track.durationSec) || 0, speaker: 0, text: String(track.groundTruth).trim() }]
      : []);

  if (!inputs.length) return { skipped: true, score: null };

  const translatedSegments = [];
  for (const item of inputs) {
    const candidates = modelHealth
      ? modelHealth.orderModels([model, ...TRANSLATION_FALLBACK_MODELS])
      : [...new Set([model, ...TRANSLATION_FALLBACK_MODELS].filter(Boolean))];
    const maxAttempts = Math.min(2, candidates.length);
    let text = '';
    for (let a = 0; a < maxAttempts; a++) {
      const attemptModel = candidates[a];
      try {
        text = await translate({
          text: item.text,
          source,
          target,
          model: attemptModel,
          timeoutMs: 12000,
          firstByteTimeoutMs: 5000,
          key,
          fetchImpl,
        });
        if (text && text.trim()) {
          modelHealth?.markSuccess(attemptModel);
          break;
        }
      } catch (err) {
        modelHealth?.markFailure(attemptModel, err);
        text = '';
      }
    }
    translatedSegments.push({ ...item, translation: text || '', done: Boolean(text && text.trim()) });
  }

  const transRes = await evaluateTranslationQuality({
    segments: translatedSegments,
    track,
    source,
    target,
    key,
    model,
    modelHealth,
    fetchImpl,
    useJudge,
  });
  return { skipped: false, ...transRes, segmentCount: translatedSegments.length };
}

export async function evaluateSummaryQuality({
  segments,
  track,
  source = 'ko',
  target = 'en',
  key,
  model = DEFAULT_POLISH_MODEL,
  fallbackModels = [DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'],
  modelHealth = null,
  fetchImpl = globalThis.fetch,
  useJudge = true,
}) {
  if (!segments.length) return { score: 0, scalingScore: 0, factRecallScore: 0, groundingScore: 0, summaryStatus: 'skipped', levels: {} };
  const levels = {};
  for (const level of ['brief', 'standard', 'detailed']) {
    try {
      levels[level] = await summarizeConversation({
        segments, source, target, level, model, fallbackModels, modelHealth, key, fetchImpl,
      });
    } catch (err) {
      levels[level] = { status: 'failed', error: err.message, overview: '', sections: [], keyPoints: [] };
    }
  }

  const readyCount = ['brief', 'standard', 'detailed'].filter(l => levels[l]?.status === 'ready').length;
  const briefLen = (levels.brief?.overview || '').length;
  const detailedLen = (levels.detailed?.overview || '').length + (levels.detailed?.sections || []).reduce((s, sec) => s + (sec.summary || '').length, 0);
  const scalingChecks = [
    readyCount === 3,
    levels.brief?.status === 'ready' && (levels.brief?.sections || []).length === 0,
    levels.standard?.status === 'ready' && Boolean(levels.standard?.overview?.trim()),
    levels.detailed?.status === 'ready' && detailedLen >= briefLen,
  ];
  const scalingScore = Number(((scalingChecks.filter(Boolean).length / scalingChecks.length) * 100).toFixed(2));

  const keyFacts = Array.isArray(track.keyFacts) ? track.keyFacts : [];
  let factRecallScore = readyCount > 0 ? 100 : 0;
  let groundingScore = readyCount > 0 ? 100 : 0;
  let judgeDetail = null;

  if (readyCount > 0 && keyFacts.length > 0 && useJudge) {
    try {
      const parsed = await callGeminiJsonJudge({
        systemPrompt: 'You are a strict summarization fact-checker. Given a transcript, a checklist of gold keyFacts, and brief/standard/detailed summaries, count how many distinct keyFacts are clearly captured by each summary level and count hallucinated/unsupported claims. Return strictly JSON: {"briefFactsHit":2,"standardFactsHit":3,"detailedFactsHit":3,"hallucinatedClaims":0,"note":"brief"}',
        userText: JSON.stringify({
          keyFacts,
          transcript: segments.map(s => `${s.text} => ${s.translation || ''}`).join('\n'),
          brief: levels.brief,
          standard: levels.standard,
          detailed: levels.detailed,
        }),
        key,
        model,
        modelHealth,
        fetchImpl,
      });
      if (parsed && Number.isFinite(parsed.detailedFactsHit)) {
        const total = keyFacts.length;
        const hitStd = Math.max(0, Math.min(total, Number(parsed.standardFactsHit) || 0));
        const hitDet = Math.max(0, Math.min(total, Number(parsed.detailedFactsHit) || 0));
        const halluc = Math.max(0, Number(parsed.hallucinatedClaims) || 0);
        factRecallScore = Number((((0.4 * hitStd + 0.6 * hitDet) / total) * 100).toFixed(2));
        groundingScore = Number(Math.max(0, 100 - halluc * 25).toFixed(2));
        judgeDetail = {
          briefFactsHit: Math.max(0, Math.min(total, Number(parsed.briefFactsHit) || 0)),
          standardFactsHit: hitStd,
          detailedFactsHit: hitDet,
          totalFacts: total,
          hallucinatedClaims: halluc,
          note: String(parsed.note || '').slice(0, 200),
        };
      }
    } catch {
      judgeDetail = null;
    }
  } else if (readyCount > 0 && keyFacts.length > 0) {
    const detBlob = `${levels.detailed?.overview || ''} ${(levels.detailed?.keyPoints || []).join(' ')}`.toLowerCase();
    let hits = 0;
    for (const fact of keyFacts) {
      const tokens = fact.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4);
      const matched = tokens.filter(t => detBlob.includes(t)).length;
      if (tokens.length > 0 && matched / tokens.length >= 0.4) hits++;
    }
    factRecallScore = Number(((hits / keyFacts.length) * 100).toFixed(2));
  }

  const score = Number((0.20 * scalingScore + 0.50 * factRecallScore + 0.30 * groundingScore).toFixed(2));
  const summaryStatus = readyCount === 3 ? 'ready' : readyCount > 0 ? 'partial' : 'failed';
  return { score, scalingScore, factRecallScore, groundingScore, summaryStatus, readyCount, judgeDetail };
}

export async function evaluateLiveTrack({
  track,
  key,
  target = 'en',
  model = DEFAULT_POLISH_MODEL,
  fallbackModels = [DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'],
  modelHealth = new ModelHealthTracker({ cooldownMs: 60000, timeoutCooldownMs: 600000 }),
  liveMode = 'offline',
  noiseMode = '',
  runThroughWorklet = false,
  evalIsolatedTranslation = true,
  useJudge = true,
  pace = 1.0,
  waitAfterStopMs = 2500,
  onProgress = null,
  fetchImpl = globalThis.fetch,
  WebSocketImpl,
}) {
  const source = track.source || 'ko';
  const trackStart = Date.now();
  const log = msg => { if (typeof onProgress === 'function') onProgress(msg); };
  let streamRes = null;
  if (liveMode === 'stream' || liveMode === 'both') {
    log(`[live-eval] ${track.id}: stream...`);
    const t0 = Date.now();
    streamRes = await evaluateLiveStreamTrack({
      track,
      key,
      target,
      model,
      noiseMode,
      runThroughWorklet,
      pace,
      waitAfterStopMs,
      fetchImpl,
      WebSocketImpl,
    });
    log(`[live-eval] ${track.id}: stream done in ${((Date.now() - t0) / 1000).toFixed(1)}s (stt=${streamRes.sttScore})`);
  }

  let offRes = null;
  if (liveMode === 'offline' || liveMode === 'both') {
    log(`[live-eval] ${track.id}: offline...`);
    const t0 = Date.now();
    offRes = await evaluateOfflineTrack({ track, key, target, model, fallbackModels, modelHealth, fetchImpl });
    log(`[live-eval] ${track.id}: offline done in ${((Date.now() - t0) / 1000).toFixed(1)}s (model=${offRes.modelUsed}, stt=${offRes.sttScore})`);
  }

  const primarySegs = offRes ? offRes.segments : (streamRes?.segments || []);
  log(`[live-eval] ${track.id}: translate...`);
  const tTrans = Date.now();
  const transRes = await evaluateTranslationQuality({ segments: primarySegs, track, source, target, key, model, modelHealth, fetchImpl, useJudge });
  let isoTransRes = null;
  if (evalIsolatedTranslation && track.groundTruth && target !== source) {
    isoTransRes = await evaluateIsolatedTranslation({ track, source, target, key, model: DEFAULT_GEMINI_MODEL, modelHealth, fetchImpl, useJudge });
  }
  log(`[live-eval] ${track.id}: translate done in ${((Date.now() - tTrans) / 1000).toFixed(1)}s (e2e=${transRes.score}, iso=${isoTransRes?.score ?? 'n/a'})`);
  log(`[live-eval] ${track.id}: summary...`);
  const tSum = Date.now();
  const sumRes = await evaluateSummaryQuality({ segments: primarySegs, track, source, target, key, model, fallbackModels, modelHealth, fetchImpl, useJudge });
  log(`[live-eval] ${track.id}: summary done in ${((Date.now() - tSum) / 1000).toFixed(1)}s (status=${sumRes.summaryStatus}, score=${sumRes.score}) · track total ${((Date.now() - trackStart) / 1000).toFixed(1)}s`);

  const cerUplift = (streamRes && !streamRes.skipped && streamRes.liveCer !== null && offRes && offRes.cer !== null)
    ? Number((streamRes.liveCer - offRes.cer).toFixed(4))
    : null;

  const scoreParts = [];
  if (offRes) scoreParts.push({ w: 0.35, v: offRes.offlineScore });
  if (streamRes && !streamRes.skipped) scoreParts.push({ w: offRes ? 0.20 : 0.55, v: streamRes.streamScore });
  scoreParts.push({ w: 0.25, v: transRes.score });
  scoreParts.push({ w: 0.20, v: sumRes.score });
  const totalW = scoreParts.reduce((a, p) => a + p.w, 0);
  const trackScore = Number((scoreParts.reduce((a, p) => a + p.w * p.v, 0) / totalW).toFixed(2));

  const primaryStt = offRes || (streamRes && !streamRes.skipped ? streamRes : null);
  return {
    id: track.id,
    title: track.title || track.id,
    source,
    target,
    durationSec: offRes?.durationSec || streamRes?.durationSec || track.durationSec || 0,
    segmentCount: primarySegs.length,
    detectedSpeakers: offRes?.detectedSpeakers || 0,
    expectedSpeakers: offRes?.expectedSpeakers || Number(track.expectedSpeakers) || 1,
    offlineSttScore: offRes ? offRes.sttScore : null,
    liveSttScore: streamRes && !streamRes.skipped ? streamRes.sttScore : null,
    contentRecall: primaryStt?.contentRecall ?? null,
    deletionRate: primaryStt?.deletionRate ?? null,
    turnCoverage: primaryStt?.turnCoverage ?? null,
    coveredTurns: primaryStt?.coveredTurns ?? 0,
    totalTurns: primaryStt?.totalTurns ?? 0,
    missedTurns: primaryStt?.missedTurns || [],
    cer: offRes?.cer ?? null,
    liveCer: streamRes && !streamRes.skipped ? streamRes.liveCer : null,
    cerUplift,
    asrScore: offRes?.offlineAsrScore ?? streamRes?.liveAsrScore ?? 0,
    purityScore: offRes?.purityScore ?? streamRes?.livePurityScore ?? 0,
    diarizationScore: offRes?.diarizationScore ?? 0,
    timestampScore: offRes?.timestampScore ?? 0,
    timestampMaeSec: offRes?.timestampMaeSec ?? 0,
    introRejectionScore: offRes?.introRejectionScore ?? 100,
    introFalseSpeechSec: offRes?.introFalseSpeechSec ?? 0,
    translationScore: transRes.score,
    translationDetail: transRes,
    isolatedTranslationScore: isoTransRes && !isoTransRes.skipped ? isoTransRes.score : null,
    isolatedTranslationDetail: isoTransRes,
    summaryStatus: sumRes.summaryStatus,
    summaryScore: sumRes.score,
    summaryDetail: sumRes,
    streamDetail: streamRes,
    trackScore,
    refineMs: offRes?.refineMs || 0,
    rtf: offRes?.rtf || 0,
    modelUsed: offRes?.modelUsed || model,
    contaminationMarkers: offRes?.contaminationMarkers || [],
  };
}

export async function runLiveAudioEval({
  rootDir,
  key,
  tracks = null,
  corpusPath = '',
  audioPath = '',
  trackFilter = '',
  source = 'auto',
  target = 'en',
  ref = '',
  liveMode = 'offline',
  noiseMode = '',
  runThroughWorklet = false,
  evalIsolatedTranslation = true,
  minSttScore = 0,
  minTranslationScore = 0,
  useJudge = true,
  model = DEFAULT_POLISH_MODEL,
  fallbackModels = [DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'],
  modelHealth = new ModelHealthTracker({ cooldownMs: 60000, timeoutCooldownMs: 600000 }),
  onProgress = msg => console.error(msg),
  fetchImpl = globalThis.fetch,
  WebSocketImpl,
}) {
  if (!key) {
    throw new Error('GEMINI_API_KEY is not set. Export GEMINI_API_KEY in your shell to run --live real-audio eval.');
  }
  const selected = Array.isArray(tracks) && tracks.length
    ? tracks
    : discoverLiveTracks(rootDir, { corpusPath, audioPath, trackFilter, source, ref });
  if (!selected.length) {
    throw new Error('No live audio tracks found for evaluation.');
  }

  const results = [];
  for (let i = 0; i < selected.length; i++) {
    const track = selected[i];
    if (typeof onProgress === 'function') {
      onProgress(`[live-eval] [${i + 1}/${selected.length}] ${track.id} (mode=${liveMode}, model=${model})`);
    }
    results.push(await evaluateLiveTrack({
      track,
      key,
      target,
      model,
      fallbackModels,
      modelHealth,
      liveMode,
      noiseMode,
      runThroughWorklet,
      evalIsolatedTranslation,
      useJudge,
      onProgress,
      fetchImpl,
      WebSocketImpl,
    }));
  }

  const avg = arr => arr.length ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)) : 0;
  const overallScore = avg(results.map(r => r.trackScore));
  const cerValues = results.map(r => r.cer ?? r.liveCer).filter(v => v !== null && Number.isFinite(v));
  const avgCer = cerValues.length ? Number((cerValues.reduce((a, b) => a + b, 0) / cerValues.length).toFixed(4)) : 0;
  const avgPurity = avg(results.map(r => r.purityScore));
  const avgRtf = Number((results.reduce((a, b) => a + (b.rtf || 0), 0) / results.length).toFixed(3));

  const liveSttVals = results.map(r => r.liveSttScore).filter(v => v !== null && Number.isFinite(v));
  const offSttVals = results.map(r => r.offlineSttScore).filter(v => v !== null && Number.isFinite(v));
  const isoTransVals = results.map(r => r.isolatedTranslationScore).filter(v => v !== null && Number.isFinite(v));
  const recallVals = results.map(r => r.contentRecall).filter(v => v !== null && Number.isFinite(v));
  const delVals = results.map(r => r.deletionRate).filter(v => v !== null && Number.isFinite(v));

  const sttLiveScore = liveSttVals.length ? avg(liveSttVals) : null;
  const sttOfflineScore = offSttVals.length ? avg(offSttVals) : null;
  const translationE2eScore = avg(results.map(r => r.translationScore));
  const translationIsolatedScore = isoTransVals.length ? avg(isoTransVals) : null;
  const avgRecall = recallVals.length ? avg(recallVals) : null;
  const avgDeletionRate = delVals.length ? Number((delVals.reduce((a, b) => a + b, 0) / delVals.length).toFixed(4)) : null;

  const dimensions = [];
  if (sttLiveScore !== null) {
    dimensions.push({
      id: 'stt_live_completeness',
      name: 'Live STT Completeness',
      score: sttLiveScore,
      summary: `liveSTT=${sttLiveScore.toFixed(1)} · worklet=${runThroughWorklet || Boolean(noiseMode)}`,
    });
  }
  if (sttOfflineScore !== null) {
    dimensions.push({
      id: 'stt_offline_completeness',
      name: 'Offline STT Completeness',
      score: sttOfflineScore,
      summary: `recall=${avgRecall != null ? `${avgRecall.toFixed(1)}%` : 'n/a'} · del=${avgDeletionRate != null ? `${(avgDeletionRate * 100).toFixed(1)}%` : 'n/a'} · offCER=${(avgCer * 100).toFixed(1)}%`,
    });
  }
  dimensions.push({
    id: 'translation_e2e_quality',
    name: 'Translation (End-to-End)',
    score: translationE2eScore,
    summary: `coverage+terms+chrF+cs${useJudge ? '+judge' : ''}`,
  });
  if (translationIsolatedScore !== null) {
    dimensions.push({
      id: 'translation_isolated_quality',
      name: 'Translation (Isolated)',
      score: translationIsolatedScore,
      summary: `clean gold transcript -> translate()`,
    });
  }
  dimensions.push({
    id: 'summary_quality_ai',
    name: 'Summary Quality (3-Level)',
    score: avg(results.map(r => r.summaryScore)),
    summary: `fact-recall+scaling across ${results.length} track(s)`,
  });

  const primarySttScore = sttOfflineScore ?? sttLiveScore ?? 0;
  const thresholdFailures = [];
  if (minSttScore > 0 && primarySttScore < minSttScore) {
    thresholdFailures.push(`STT completeness ${primarySttScore.toFixed(1)} < min ${minSttScore}`);
  }
  if (minTranslationScore > 0 && translationE2eScore < minTranslationScore) {
    thresholdFailures.push(`Translation score ${translationE2eScore.toFixed(1)} < min ${minTranslationScore}`);
  }

  return {
    liveMode,
    overallScore,
    sttOfflineScore,
    sttLiveScore,
    translationE2eScore,
    translationIsolatedScore,
    avgRecall,
    avgDeletionRate,
    avgCer,
    avgPurity,
    avgRtf,
    thresholdsPassed: thresholdFailures.length === 0,
    thresholdFailures,
    dimensions,
    tracks: results,
  };
}
