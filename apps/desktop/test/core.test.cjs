'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_POLISH_MODEL,
  GEMINI_LIVE_STT_MODEL,
  GEMINI_LIVE_TRANSLATE_MODEL,
  parseCustomVocabulary,
  computeStablePrefix,
  ModelHealthTracker,
  filterNonSpeechTranscript,
  filterTranscriptForSource,
  filterTranscriptForPair,
  isTwoWayPair,
  resolveTwoWayRouting,
  mergeTranscript,
  findLiveSentenceSplit,
  normalizeSettings,
  splitBySpeaker,
  parseSSE,
  fastThinkingConfig,
  buildGenerationConfig,
  looksLikeContinuation,
  parseRefinedTranslationStream,
  parseBilingualStream,
  translate,
  transcribeAndTranslateWithGemini,
  transcribeWithGemini,
  transcribeWithGroq,
  TranslationQueue,
  SUMMARY_LEVELS,
  DEFAULT_SUMMARY_LEVEL,
  normalizeSummaryLevel,
  summarizeConversation,
  splitWavIntoChunks,
  measureWavSpeechActiveRatio,
  dedupeOverlappingOfflineSegments,
  parseOfflineTranscriptResponse,
  transcribeAudioOffline,
  exportTranscript,
} = require('../src/core.cjs');
const { SpeechSession } = require('../src/speech.cjs');
const { encodeWav } = require('../src/vad.cjs');

const tick = () => new Promise(resolve => setImmediate(resolve));

function makeSpeechPcm(durationMs = 500, amplitude = 12000, sampleRate = 16000) {
  const samples = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.round(amplitude * Math.sin((2 * Math.PI * 1000 * i) / sampleRate));
    buf.writeInt16LE(value, i * 2);
  }
  return buf;
}

function makeSilencePcm(durationMs = 950, sampleRate = 16000) {
  return Buffer.alloc(Math.round((durationMs / 1000) * sampleRate) * 2);
}

test('settings restrict model syntax, languages, stt provider, noiseMode, and translation intervals', () => {
  assert.deepEqual(normalizeSettings({ source: '__proto__', target: '__proto__', sttProvider: 'bad', model: 'https://evil', liveInterval: 1, noiseMode: 'invalid' }), {
    source: 'auto', target: 'en', twoWay: false, sttProvider: 'gemini-live', model: DEFAULT_GEMINI_MODEL, polishModel: DEFAULT_POLISH_MODEL, liveInterval: 1500, noiseMode: 'voice-focus', customVocabulary: '', remember: true, refineContext: true, summaryLevel: 'standard', googleDriveClientId: '', googleDriveSyncEnabled: true,
  });
  const valid = normalizeSettings({ source: 'ko', target: 'en', sttProvider: 'groq', model: 'gemini-3.6-flash', polishModel: '', liveInterval: '0', noiseMode: 'raw-dialogue', customVocabulary: 'Kubernetes, 번호판', remember: false, refineContext: false, summaryLevel: 'brief' });
  assert.deepEqual(valid, {
    source: 'ko', target: 'en', twoWay: false, sttProvider: 'groq', model: 'gemini-3.6-flash', polishModel: '', liveInterval: 0, noiseMode: 'raw-dialogue', customVocabulary: 'Kubernetes, 번호판', remember: false, refineContext: false, summaryLevel: 'brief', googleDriveClientId: '', googleDriveSyncEnabled: true,
  });
  assert.equal(normalizeSettings({ source: 'en', target: 'ko', twoWay: true }).twoWay, true);
  assert.equal(normalizeSettings({ source: 'auto', target: 'ko', twoWay: true }).twoWay, false);
  assert.equal(normalizeSettings({ source: 'en', target: 'en', twoWay: true }).twoWay, false);
  assert.equal(normalizeSettings({ sttProvider: 'gemini-live-translate' }).sttProvider, 'gemini-live-translate');
  assert.equal(normalizeSettings({ sttProvider: 'soniox' }).sttProvider, 'soniox');
  assert.equal(normalizeSettings({ polishModel: 'gemini-4-hydrogen' }).polishModel, 'gemini-4-hydrogen');
  assert.equal(normalizeSettings({ polishModel: 'bad-model' }).polishModel, DEFAULT_POLISH_MODEL);
  assert.equal(normalizeSettings({ liveInterval: 1500 }).liveInterval, 1500);
  assert.equal(normalizeSettings({ liveInterval: 5000 }).liveInterval, 5000);
});

test('looksLikeContinuation detects split clauses and mid-sentence breaks', () => {
  assert.equal(looksLikeContinuation('오늘 회의에서 새 디자인을', '발표하지 않기로 했어요.'), true);
  assert.equal(looksLikeContinuation('We met yesterday.', 'and talked about it'), true);
  assert.equal(looksLikeContinuation('We met yesterday.', ', right?'), true);
  assert.equal(looksLikeContinuation('We met yesterday.', 'Today is different.'), false);
  assert.equal(looksLikeContinuation('', 'Hello.'), false);
});

test('parseRefinedTranslationStream streams CURRENT cleanly, extracts valid REFINE lines, and falls back to plain text', () => {
  const validIds = new Set(['seg-1', 'seg-2']);
  assert.deepEqual(parseRefinedTranslationStream('CUR', validIds, false), { text: '', refinements: [] });
  assert.deepEqual(parseRefinedTranslationStream('CURRENT: Hello world\nREF', validIds, false), {
    text: 'Hello world',
    refinements: [],
  });
  assert.deepEqual(
    parseRefinedTranslationStream(
      'CURRENT: we decided not to present it.\nREFINE seg-1: At today’s meeting, regarding the new design,\nREFINE unknown-id: ignored\nREFINE seg-2: updated',
      validIds,
      true,
    ),
    {
      text: 'we decided not to present it.',
      refinements: [
        { id: 'seg-1', text: 'At today’s meeting, regarding the new design,' },
        { id: 'seg-2', text: 'updated' },
      ],
    },
  );
  assert.deepEqual(parseRefinedTranslationStream('Plain translation fallback', validIds, true), {
    text: 'Plain translation fallback',
    refinements: [],
  });
});

test('translate with refineContext sends recentChunks and emits both streamed deltas and refinements in one call', async () => {
  const deltas = [];
  let refinements = [];
  let sentPayload = null;
  let calls = 0;

  const text = await translate({
    text: '발표하지 않기로 했어요.',
    source: 'ko',
    target: 'en',
    refineContext: true,
    recentChunks: [
      { id: 'c-1', original: '오늘 회의에서 새 디자인을', translation: 'The new design at today’s meeting' },
    ],
    key: 'gem-key',
    onDelta: val => deltas.push(val),
    onRefinements: items => { refinements = items; },
    fetchImpl: async (_url, options) => {
      calls++;
      sentPayload = JSON.parse(JSON.parse(options.body).contents[0].parts[0].text);
      return fakeStream([
        { candidates: [{ content: { parts: [{ text: 'CURRENT: we decided ' }] } }] },
        { candidates: [{ content: { parts: [{ text: 'not to present it.\nREFINE c-1: At today’s meeting, the new design' }] }, finishReason: 'STOP' }] },
      ]);
    },
  });

  assert.equal(calls, 1);
  assert.equal(sentPayload.continuesPrevious, true);
  assert.equal(sentPayload.recentChunks.length, 1);
  assert.equal(text, 'we decided not to present it.');
  assert.deepEqual(deltas, ['we decided ', 'we decided not to present it.']);
  assert.deepEqual(refinements, [{ id: 'c-1', text: 'At today’s meeting, the new design' }]);
});

test('mergeTranscript handles cumulative updates and incremental deltas without duplication', () => {
  assert.equal(mergeTranscript('', 'Hello'), 'Hello');
  assert.equal(mergeTranscript('Hello', 'Hello world'), 'Hello world');
  assert.equal(mergeTranscript('Hello', ' world'), 'Hello world');
  assert.equal(mergeTranscript('Hello', ''), 'Hello');
});

test('speaker boundaries and language changes preserve spoken content', () => {
  const result = splitBySpeaker({ transcript: 'Hello world. Xin chào!', words: [
    { word: 'hello', punctuated_word: 'Hello', speaker: 0, language: 'en', start: 0, end: .3 },
    { word: 'world', punctuated_word: 'world.', speaker: 0, language: 'en', start: .4, end: .8 },
    { word: 'xin', punctuated_word: 'Xin', speaker: 1, language: 'vi', start: 1, end: 1.2 },
    { word: 'chào', punctuated_word: 'chào!', speaker: 1, language: 'vi', start: 1.3, end: 1.6 },
  ] });
  assert.equal(result.length, 2);
  assert.equal(result[0].text, 'Hello world.');
  assert.equal(result[1].text, 'Xin chào!');
  assert.equal(result[1].speaker, 1);
  assert.equal(result[1].start, 1);
  assert.equal(result[1].end, 1.6);
  assert.equal(splitBySpeaker({ transcript: '你好', words: [{ word: '你' }, { word: '好' }] })[0].text, '你好');
});

test('SSE parsing survives UTF-8 and CRLF split at every possible byte boundary', async () => {
  const bytes = new TextEncoder().encode(': ping\r\n\r\nevent: message\r\ndata: {"candidates":[{"content":{"parts":[{"text":"안녕 🌍"}]}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
  async function* chunks() { for (const byte of bytes) yield Uint8Array.of(byte); }
  const events = [];
  for await (const event of parseSSE(chunks())) events.push(event);
  assert.equal(events.length, 1);
  assert.equal(events[0].candidates[0].content.parts[0].text, '안녕 🌍');
});

function fakeStream(events) {
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('Gemini translation streams deltas, ignores thought parts, and uses source hint + bounded context', async () => {
  const deltas = [];
  let capturedUrl = '', capturedBody = null;
  const result = await translate({
    text: '안녕하세요',
    source: 'ko',
    target: 'en',
    key: 'test-gemini-key',
    model: 'gemini-3.5-flash-lite',
    context: ['1', '2', '3', '4', '5', '6'],
    onDelta: value => deltas.push(value),
    fetchImpl: async (url, options) => {
      capturedUrl = url;
      capturedBody = JSON.parse(options.body);
      assert.equal(options.headers['x-goog-api-key'], 'test-gemini-key');
      return fakeStream([
        { candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }] } }] },
        { candidates: [{ content: { parts: [{ text: 'Hel' }] } }] },
        { candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }] },
      ]);
    },
  });
  assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse');
  assert.equal(result, 'Hello');
  assert.deepEqual(deltas, ['Hel', 'Hello']);
  assert.deepEqual(capturedBody.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });
  assert.match(capturedBody.systemInstruction.parts[0].text, /English/);
  assert.match(capturedBody.systemInstruction.parts[0].text, /Korean/);
  assert.deepEqual(JSON.parse(capturedBody.contents[0].parts[0].text).previousSpeech, ['2', '3', '4', '5', '6']);
});

test('fastThinkingConfig and buildGenerationConfig match each model family constraints', () => {
  assert.deepEqual(fastThinkingConfig('gemini-3.6-flash'), { thinkingLevel: 'MINIMAL' });
  assert.deepEqual(fastThinkingConfig('gemini-3.5-flash-lite'), { thinkingLevel: 'MINIMAL' });
  assert.deepEqual(fastThinkingConfig('gemini-3.8-flash'), { thinkingLevel: 'LOW' });
  assert.deepEqual(fastThinkingConfig('gemini-4-hydrogen'), { thinkingLevel: 'LOW' });
  assert.deepEqual(fastThinkingConfig('gemini-2.5-flash'), { thinkingBudget: 0 });
  assert.equal(fastThinkingConfig('gemini-unknown'), undefined);

  assert.deepEqual(buildGenerationConfig('gemini-3.6-flash', { maxOutputTokens: 1024 }), {
    maxOutputTokens: 1024,
    thinkingConfig: { thinkingLevel: 'MINIMAL' },
  });
  assert.deepEqual(buildGenerationConfig('gemini-3.8-flash', { maxOutputTokens: 1024 }), {
    maxOutputTokens: 1024,
    thinkingConfig: { thinkingLevel: 'LOW' },
  });
  assert.deepEqual(buildGenerationConfig('gemini-4-hydrogen', { maxOutputTokens: 1024 }), {
    maxOutputTokens: 1024,
    thinkingConfig: { thinkingLevel: 'LOW' },
  });
  assert.deepEqual(buildGenerationConfig('gemini-3.5-flash-lite', { maxOutputTokens: 1024 }), {
    temperature: 0,
    maxOutputTokens: 1024,
    thinkingConfig: { thinkingLevel: 'MINIMAL' },
  });
  assert.deepEqual(buildGenerationConfig('gemini-2.5-flash', { maxOutputTokens: 1024 }), {
    temperature: 0,
    maxOutputTokens: 1024,
    thinkingConfig: { thinkingBudget: 0 },
  });
});

test('parseBilingualStream handles partial markers, bilingual output, and EMPTY silence', () => {
  assert.deepEqual(parseBilingualStream('EMPTY', 'auto', true), { empty: true, language: '', text: '', translation: '' });
  assert.deepEqual(parseBilingualStream('LANG: ko\nORIG: 안녕하세요\nTR', 'auto', false), {
    empty: false, language: 'ko', text: '안녕하세요', translation: '',
  });
  assert.deepEqual(parseBilingualStream('LANG: ko\nORIG: 안녕하세요\nTRANS: Xin ch', 'auto', false), {
    empty: false, language: 'ko', text: '안녕하세요', translation: 'Xin ch',
  });
  assert.deepEqual(parseBilingualStream('```text\nLANG: ko\nORIG: 안녕하세요\nTRANS: Xin chào\n```', 'auto', true), {
    empty: false, language: 'ko', text: '안녕하세요', translation: 'Xin chào',
  });
});

test('transcribeAndTranslateWithGemini streams original and translated text in one call', async () => {
  const wav = encodeWav(makeSpeechPcm(400));
  const updates = [];
  let calls = 0;
  const result = await transcribeAndTranslateWithGemini({
    wav,
    source: 'ko',
    target: 'vi',
    context: ['이전 말'],
    model: 'gemini-3.5-flash-lite',
    key: 'gem-key',
    onUpdate: state => updates.push({ ...state }),
    fetchImpl: async (url, options) => {
      calls++;
      assert.match(url, /gemini-3\.5-flash-lite:streamGenerateContent\?alt=sse$/);
      const body = JSON.parse(options.body);
      assert.equal(body.contents[0].parts[0].inlineData.mimeType, 'audio/wav');
      assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });
      return fakeStream([
        { candidates: [{ content: { parts: [{ text: 'LANG: ko\nORIG: 안녕' }] } }] },
        { candidates: [{ content: { parts: [{ text: '하세요\nTRANS: Xin ' }] } }] },
        { candidates: [{ content: { parts: [{ text: 'chào' }] }, finishReason: 'STOP' }] },
      ]);
    },
  });
  assert.equal(calls, 1);
  assert.ok(updates.some(u => u.text === '안녕' && u.translation === ''));
  assert.ok(updates.some(u => u.text === '안녕하세요' && u.translation === 'Xin '));
  assert.deepEqual(result, { empty: false, language: 'ko', text: '안녕하세요', translation: 'Xin chào' });
});

test('Gemini translation surfaces HTTP errors, safety blocks, truncation, and incomplete streams', async () => {
  const input = { text: 'Hi', target: 'ko', key: 'x', model: 'gemini-3.5-flash-lite' };
  await assert.rejects(translate({ text: 'Hi', target: 'ko', key: '' }), /Gemini API key/);
  await assert.rejects(translate({ ...input, fetchImpl: async () => new Response('', { status: 401 }) }), /rejected the API key/);
  await assert.rejects(translate({ ...input, fetchImpl: async () => new Response('', { status: 404 }) }), /not found/);
  await assert.rejects(translate({ ...input, fetchImpl: async () => new Response('', { status: 429 }) }), /rate limit/);
  await assert.rejects(translate({ ...input, fetchImpl: async () => fakeStream([{ error: { code: 503, status: 'UNAVAILABLE' } }]) }), /busy/);
  await assert.rejects(translate({ ...input, fetchImpl: async () => fakeStream([{ promptFeedback: { blockReason: 'SAFETY' } }]) }), /safety/);
  await assert.rejects(translate({ ...input, fetchImpl: async () => fakeStream([{ candidates: [{ content: { parts: [{ text: '안녕' }] } }] }]) }), /ended early/);
  await assert.rejects(translate({ ...input, fetchImpl: async () => fakeStream([{ candidates: [{ finishReason: 'MAX_TOKENS' }] }]) }), /cut short/);
  await assert.rejects(translate({ ...input, fetchImpl: async () => fakeStream([{ candidates: [{ finishReason: 'SAFETY' }] }]) }), /safety/);
  await assert.rejects(translate({ ...input, fetchImpl: async () => fakeStream([{ candidates: [{ finishReason: 'STOP' }] }]) }), /ended early/);
});

test('transcribeWithGemini sends inline WAV audio and parses JSON transcript + language', async () => {
  const wav = encodeWav(makeSpeechPcm(400));
  let body;
  const result = await transcribeWithGemini({
    wav,
    source: 'ko',
    model: 'gemini-3.5-flash-lite',
    key: 'gem-key',
    fetchImpl: async (url, options) => {
      assert.match(url, /gemini-3\.5-flash-lite:generateContent$/);
      assert.equal(options.headers['x-goog-api-key'], 'gem-key');
      body = JSON.parse(options.body);
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"text":"안녕하세요","language":"ko"}' }] } }],
      }), { headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(body.contents[0].parts[0].inlineData.mimeType, 'audio/wav');
  assert.equal(result.text, '안녕하세요');
  assert.equal(result.language, 'ko');

  const empty = await transcribeWithGemini({
    wav,
    source: 'auto',
    key: 'gem-key',
    fetchImpl: async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '```json\n{"text":"","language":""}\n```' }] } }],
    })),
  });
  assert.deepEqual(empty, { text: '', language: '' });
});

test('transcribeWithGroq uploads WAV FormData, filters silence hallucinations, and maps language tags', async () => {
  const wav = encodeWav(makeSpeechPcm(400));
  const result = await transcribeWithGroq({
    wav,
    source: 'ko',
    key: 'groq-key',
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://api.groq.com/openai/v1/audio/transcriptions');
      assert.equal(options.headers.Authorization, 'Bearer groq-key');
      assert.ok(options.body instanceof FormData);
      assert.equal(options.body.get('model'), 'whisper-large-v3-turbo');
      assert.equal(options.body.get('language'), 'ko');
      return new Response(JSON.stringify({
        text: '오늘 회의 시작할게요.',
        language: 'Korean',
        segments: [{ no_speech_prob: 0.02 }],
      }));
    },
  });
  assert.deepEqual(result, { text: '오늘 회의 시작할게요.', language: 'ko' });

  const hallucination = await transcribeWithGroq({
    wav,
    source: 'auto',
    key: 'groq-key',
    fetchImpl: async (_url, options) => {
      assert.equal(options.body.get('language'), null);
      return new Response(JSON.stringify({
        text: 'Thank you.',
        language: 'English',
        segments: [{ no_speech_prob: 0.94 }],
      }));
    },
  });
  assert.deepEqual(hallucination, { text: '', language: '' });

  await assert.rejects(
    transcribeWithGroq({ wav, key: 'bad', fetchImpl: async () => new Response('', { status: 401 }) }),
    /Groq rejected the API key/,
  );
  await assert.rejects(
    transcribeWithGroq({ wav, key: 'k', fetchImpl: async () => new Response('', { status: 429 }) }),
    /rate limit/,
  );
});

test('a finalized caption supersedes an interim translation, including stale late deltas', async () => {
  const calls = [], events = [];
  const queue = new TranslationQueue(job => new Promise(resolve => calls.push({ job, resolve })), event => events.push(event), 2);
  queue.submit({ id: 'a', text: 'interim', final: false, target: 'en' });
  queue.submit({ id: 'a', text: 'confirmed', final: true, target: 'en' });
  assert.equal(calls[0].job.signal.aborted, true);
  calls[0].job.onDelta('stale'); calls[0].resolve('stale');
  calls[1].job.onDelta('current'); calls[1].resolve('current');
  await tick();
  assert.equal(events.length, 2);
  assert.ok(events.every(event => event.text === 'current'));
  assert.equal(events.at(-1).done, true);
  queue.dispose();
});

test('queue gives finalized speech priority and does not emit after reset', async () => {
  const calls = [], events = [];
  const queue = new TranslationQueue(job => new Promise(resolve => calls.push({ job, resolve })), event => events.push(event), 1);
  queue.submit({ id: 'a', final: true }); queue.submit({ id: 'b', final: false }); queue.submit({ id: 'c', final: true });
  calls[0].resolve('a'); await tick(); assert.equal(calls[1].job.id, 'c');
  queue.dispose(); calls[1].job.onDelta('hidden'); calls[1].resolve('hidden'); await tick();
  assert.equal(events.length, 1); assert.equal(calls.length, 2);
});

test('queue auto-retries finalized jobs after 429 cooldown and suppresses speculative interim 429 errors', async () => {
  let finalAttempts = 0;
  const events = [];
  const queue = new TranslationQueue(async job => {
    if (!job.final) {
      const err = new Error('rate limit');
      err.rateLimited = true;
      err.retryAfterMs = 25;
      throw err;
    }
    finalAttempts++;
    if (finalAttempts === 1) {
      const err = new Error('rate limit');
      err.rateLimited = true;
      err.retryAfterMs = 25;
      throw err;
    }
    return 'Translated after retry';
  }, event => events.push(event), 2, { maxRateLimitRetries: 2, defaultCooldownMs: 25 });

  try {
    queue.submit({ id: 'interim-1', text: 'half', final: false, target: 'en' });
    await tick();
    await tick();
    assert.ok(!events.some(e => e.type === 'translation-error'));

    queue.submit({ id: 'final-1', text: 'full sentence', final: true, target: 'en' });
    await new Promise(resolve => setTimeout(resolve, 65));
    await tick();

    assert.equal(finalAttempts, 2);
    assert.ok(!events.some(e => e.type === 'translation-error'));
    assert.ok(events.some(e => e.type === 'translation' && e.id === 'final-1' && e.text === 'Translated after retry' && e.done === true));
  } finally {
    queue.dispose();
  }
});

test('queue auto-retries finalized jobs on transient 503 errors without triggering global 429 cooldown', async () => {
  let finalAttempts = 0;
  const events = [];
  const queue = new TranslationQueue(async () => {
    finalAttempts++;
    if (finalAttempts === 1) {
      const err = new Error('Gemini is busy. Please retry.');
      err.status = 503;
      err.retryable = true;
      err.retryAfterMs = 20;
      throw err;
    }
    return 'Translated after 503 retry';
  }, event => events.push(event), 2, { maxRateLimitRetries: 2, defaultCooldownMs: 25 });

  try {
    queue.submit({ id: 'final-503', text: 'full sentence', final: true, target: 'en' });
    await new Promise(resolve => setTimeout(resolve, 60));
    await tick();

    assert.equal(finalAttempts, 2);
    assert.equal(queue.cooldownUntil, 0);
    assert.ok(!events.some(e => e.type === 'translation-error'));
    assert.ok(events.some(e => e.type === 'translation' && e.id === 'final-503' && e.text === 'Translated after 503 retry' && e.done === true));
  } finally {
    queue.dispose();
  }
});

test('continuous speech is throttled, deduplicates identical interim text, and respects final-only mode (liveInterval=0)', () => {
  const events = [];
  const speech = new SpeechSession({ sttProvider: 'deepgram', target: 'en', liveInterval: 1800 }, { gemini: 'g' }, e => events.push(e));
  speech.queue.dispose();
  const submitted = [];
  speech.queue = { submit: row => submitted.push(row), cancel() {}, dispose() {} };
  const message = { type: 'Results', start: 0, duration: 2, is_final: false, channel: { alternatives: [{ transcript: 'A long conversation' }] } };
  speech.consume(message); speech.consume(message);
  assert.equal(submitted.length, 1); assert.equal(events.length, 2);
  // Identical text after throttle interval does not trigger redundant API call.
  speech.lastInterimAt = Date.now() - 1900; speech.consume(message);
  assert.equal(submitted.length, 1);
  // Updated interim text after interval triggers translation.
  speech.consume({ ...message, channel: { alternatives: [{ transcript: 'A long conversation continues' }] } });
  assert.equal(submitted.length, 2);
  speech.consume({ ...message, is_final: true });
  assert.equal(submitted.length, 3); assert.equal(submitted[2].final, true);
  assert.equal(submitted[2].id, submitted[0].id);
  speech.dispose();

  // Final-only mode (liveInterval = 0) skips all interim translation requests.
  const finalOnly = new SpeechSession({ sttProvider: 'deepgram', target: 'en', liveInterval: 0 }, { gemini: 'g' }, () => {});
  finalOnly.queue.dispose();
  const finalSubmitted = [];
  finalOnly.queue = { submit: row => finalSubmitted.push(row), cancel() {}, dispose() {} };
  finalOnly.consume(message);
  assert.equal(finalSubmitted.length, 0);
  finalOnly.consume({ ...message, is_final: true });
  assert.equal(finalSubmitted.length, 1);
  finalOnly.dispose();
});

test('unexpected speech closure preserves the last interim caption as unconfirmed', () => {
  const events = [];
  const speech = new SpeechSession({ sttProvider: 'deepgram', target: 'ko', liveInterval: 1000 }, { gemini: 'g' }, e => events.push(e));
  speech.queue.dispose();
  speech.queue = { submit() {}, cancel() {}, dispose() {} };
  speech.consume({ type: 'Results', start: 4, duration: 1, channel: { alternatives: [{ transcript: 'last words' }] } });
  speech.finishInterim();
  assert.equal(events.at(-1).segment.unconfirmed, true);
  assert.equal(events.at(-1).segment.text, 'last words');
  speech.dispose();
});

test('Deepgram session respects explicit source language, pause/resume, and live source switching', async () => {
  const sockets = [];
  class FakeSocket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      this.bufferedAmount = 0;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => this.emit('open'));
    }
    send(data) { this.sent.push(data); }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'deepgram', source: 'ko', target: 'en', liveInterval: 1800 },
    { gemini: 'g', deepgram: 'dg' },
    e => events.push(e),
    { WebSocketImpl: FakeSocket },
  );

  try {
    await speech.start(16000, 0);
    assert.match(sockets[0].url, /language=ko/);

    speech.audio(new Int16Array([100, 200]).buffer);
    assert.equal(sockets[0].sent.length, 1);

    speech.pause();
    speech.audio(new Int16Array([300, 400]).buffer);
    assert.equal(sockets[0].sent.length, 2);
    assert.equal(JSON.parse(sockets[0].sent[1]).type, 'Finalize');
    assert.equal(events.at(-1).type, 'paused');

    await speech.resume();
    speech.audio(new Int16Array([500, 600]).buffer);
    assert.equal(sockets[0].sent.length, 3);
    assert.equal(events.at(-1).type, 'resumed');

    await speech.setSource('en');
    assert.equal(sockets.length, 2);
    assert.match(sockets[1].url, /language=en/);
    assert.ok(!events.some(e => e.type === 'stopped'));
  } finally {
    speech.dispose();
  }
});

test('VAD-backed SpeechSession transcribes via Groq/Gemini, translates via Gemini, and flushes on pause', async () => {
  const fetchCalls = [];
  const fakeFetch = async (url) => {
    fetchCalls.push(url);
    if (url.includes('groq.com')) {
      return new Response(JSON.stringify({ text: '안녕하세요', language: 'korean', segments: [{ no_speech_prob: 0.01 }] }));
    }
    return fakeStream([{ candidates: [{ content: { parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }] }]);
  };

  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'groq', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite', liveInterval: 1800 },
    { gemini: 'gem-key', groq: 'groq-key' },
    e => events.push(e),
    { fetchImpl: fakeFetch },
  );

  await speech.start(16000, 0);
  speech.audio(makeSpeechPcm(500));
  // Pausing while speaking flushes the active speech utterance immediately.
  speech.pause();
  // Audio sent while paused is ignored.
  speech.audio(makeSpeechPcm(500));
  speech.audio(makeSilencePcm(950));

  await speech.sttChain;
  await tick();
  await tick();

  assert.equal(fetchCalls.filter(u => u.includes('groq.com')).length, 1);
  assert.equal(fetchCalls.filter(u => u.includes('streamGenerateContent')).length, 1);
  assert.ok(events.some(e => e.type === 'paused'));
  assert.ok(events.some(e => e.type === 'segment' && e.segment.text === '안녕하세요' && e.segment.language === 'ko'));
  assert.ok(events.some(e => e.type === 'translation' && e.text === 'Hello' && e.done === true));

  await speech.resume();
  speech.stop();
  await tick();
  assert.ok(events.some(e => e.type === 'stopped' && e.unexpected === false));
  speech.dispose();
});

test('Gemini Live SpeechSession streams interim & final transcripts, flushes on pause, and reconnects on resume', async () => {
  const sockets = [];
  class FakeLiveSocket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      this.bufferedAmount = 0;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => this.emit('open'));
    }
    send(raw) {
      const parsed = JSON.parse(raw);
      this.sent.push(parsed);
      if (parsed.setup) {
        queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  const fakeFetch = async () => fakeStream([
    { candidates: [{ content: { parts: [{ text: 'Xin chào' }] }, finishReason: 'STOP' }] },
  ]);

  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'vi', model: 'gemini-3.6-flash', liveInterval: 1000 },
    { gemini: 'gem-key' },
    e => events.push(e),
    { WebSocketImpl: FakeLiveSocket, fetchImpl: fakeFetch, livePauseFallbackMs: 25 },
  );

  await speech.start(16000, 0);
  assert.match(sockets[0].url, /BidiGenerateContent/);
  const setup = sockets[0].sent[0].setup;
  assert.equal(setup.model, `models/${GEMINI_LIVE_STT_MODEL}`);
  assert.deepEqual(setup.inputAudioTranscription.languageCodes, ['ko-KR']);
  assert.equal(setup.inputAudioTranscription.mode, 'VERBATIM');
  assert.equal(setup.realtimeInputConfig.activityHandling, 'NO_INTERRUPTION');
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity, 'START_SENSITIVITY_LOW');
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.endOfSpeechSensitivity, 'END_SENSITIVITY_HIGH');
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.prefixPaddingMs, 300);
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 650);
  assert.equal(
    new SpeechSession({ sttProvider: 'gemini-live', noiseMode: 'raw-dialogue' }, { gemini: 'k' }, () => {}).buildGeminiLiveSetup(false)
      .setup.realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity,
    'START_SENSITIVITY_HIGH',
  );

  speech.audio(makeSpeechPcm(100));
  assert.equal(sockets[0].sent[1].realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');

  // Interim live transcription streams immediately.
  sockets[0].emit('message', JSON.stringify({ serverContent: { interimInputTranscription: { text: '안녕' } } }));
  await tick();
  assert.ok(events.some(e => e.type === 'segment' && e.segment.final === false && e.segment.text === '안녕'));

  // Final turn updates + translates.
  sockets[0].emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '안녕하세요', finished: true } } }));
  await tick();
  await tick();
  assert.ok(events.some(e => e.type === 'segment' && e.segment.final === true && e.segment.text === '안녕하세요'));
  assert.ok(events.some(e => e.type === 'translation' && e.done === true && e.text === 'Xin chào'));

  // Pausing sends audioStreamEnd and auto-finalizes buffered interim speech even if socket closes while paused.
  sockets[0].emit('message', JSON.stringify({ serverContent: { interimInputTranscription: { text: '감사합니다' } } }));
  speech.pause();
  assert.equal(sockets[0].sent.at(-1).realtimeInput.audioStreamEnd, true);
  sockets[0].close();
  await new Promise(resolve => setTimeout(resolve, 40));
  await tick();
  assert.ok(events.some(e => e.type === 'paused'));
  assert.ok(events.some(e => e.type === 'segment' && e.segment.final === true && e.segment.text === '감사합니다'));
  assert.ok(!events.some(e => e.type === 'stopped'));

  // Resuming reconnects a fresh WebSocket seamlessly.
  await speech.resume();
  assert.equal(sockets.length, 2);
  assert.ok(events.some(e => e.type === 'resumed'));

  speech.dispose();
});

test('Gemini Live SpeechSession falls back to Gemini Audio VAD when Live setup is rejected', async () => {
  class FailingLiveSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      queueMicrotask(() => this.emit('open'));
    }
    send() {
      queueMicrotask(() => this.emit('message', JSON.stringify({ error: { message: 'Model not supported' } })));
    }
    terminate() { this.readyState = 3; }
  }

  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'auto', target: 'vi', model: 'gemini-3.6-flash' },
    { gemini: 'gem-key' },
    e => events.push(e),
    { WebSocketImpl: FailingLiveSocket },
  );

  await speech.start(16000, 0);
  assert.equal(speech.provider(), 'gemini');
  assert.ok(events.some(e => e.type === 'notice' && /Gemini Audio/.test(e.message)));
  assert.ok(events.some(e => e.type === 'connected'));
  speech.dispose();
});

test('Gemini Audio SpeechSession uses a single streaming call per utterance and skips EMPTY silence', async () => {
  let callIndex = 0;
  const fakeFetch = async () => {
    callIndex++;
    if (callIndex === 1) {
      return fakeStream([
        { candidates: [{ content: { parts: [{ text: 'LANG: ko\nORIG: 반갑' }] } }] },
        { candidates: [{ content: { parts: [{ text: '습니다\nTRANS: Rất vui ' }] } }] },
        { candidates: [{ content: { parts: [{ text: 'được gặp bạn' }] }, finishReason: 'STOP' }] },
      ]);
    }
    return fakeStream([{ candidates: [{ content: { parts: [{ text: 'EMPTY' }] }, finishReason: 'STOP' }] }]);
  };

  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini', source: 'auto', target: 'vi', model: 'gemini-3.5-flash-lite', liveInterval: 1800 },
    { gemini: 'gem-key' },
    e => events.push(e),
    { fetchImpl: fakeFetch },
  );

  await speech.start(16000, 0);
  speech.audio(makeSpeechPcm(400));
  speech.audio(makeSilencePcm(600));
  await speech.waitForStt();

  assert.equal(callIndex, 1);
  assert.ok(events.some(e => e.type === 'segment' && e.segment.final === false && e.segment.text === '반갑'));
  assert.ok(events.some(e => e.type === 'segment' && e.segment.final === true && e.segment.text === '반갑습니다' && e.segment.language === 'ko'));
  assert.ok(events.some(e => e.type === 'translation' && e.done === false && e.text === 'Rất vui '));
  assert.ok(events.some(e => e.type === 'translation' && e.done === true && e.text === 'Rất vui được gặp bạn'));

  const prevSegments = events.filter(e => e.type === 'segment').length;
  speech.audio(makeSpeechPcm(400));
  speech.audio(makeSilencePcm(600));
  await speech.waitForStt();

  assert.equal(callIndex, 2);
  assert.equal(events.filter(e => e.type === 'segment').length, prevSegments);
  speech.dispose();
});

test('Gemini Live SpeechSession refines earlier split-sentence chunks in one call and skips no-op refinements', async () => {
  const sockets = [];
  class FakeLiveSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      this.bufferedAmount = 0;
      sockets.push(this);
      queueMicrotask(() => this.emit('open'));
    }
    send(raw) {
      const parsed = JSON.parse(raw);
      if (parsed.setup) queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  let fetchCount = 0;
  let secondPayload = null;
  const fakeFetch = async (_url, options) => {
    fetchCount++;
    const body = JSON.parse(JSON.parse(options.body).contents[0].parts[0].text);
    if (fetchCount === 1) {
      assert.equal(body.recentChunks, undefined);
      return fakeStream([{ candidates: [{ content: { parts: [{ text: 'The new design at the meeting' }] }, finishReason: 'STOP' }] }]);
    }
    secondPayload = body;
    const prevId = body.recentChunks[0].id;
    return fakeStream([{
      candidates: [{
        content: {
          parts: [{
            text: `CURRENT: we decided not to present it.\nREFINE ${prevId}: At today’s meeting, regarding the new design,`,
          }],
        },
        finishReason: 'STOP',
      }],
    }]);
  };

  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite', liveInterval: 0, refineContext: true },
    { gemini: 'gem-key' },
    e => events.push(e),
    { WebSocketImpl: FakeLiveSocket, fetchImpl: fakeFetch, paragraphMerge: false },
  );

  try {
    await speech.start(16000, 0);
    sockets[0].emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '오늘 회의에서 새 디자인을', finished: true } } }));
    await tick();
    await tick();

    const seg1 = events.find(e => e.type === 'segment' && e.segment.final);
    assert.ok(seg1);

    sockets[0].emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '발표하지 않기로 했어요.', finished: true } } }));
    await tick();
    await tick();

    assert.equal(fetchCount, 2);
    assert.equal(secondPayload.continuesPrevious, true);
    assert.equal(secondPayload.recentChunks[0].id, seg1.segment.id);
    assert.ok(events.some(e => e.type === 'translation-refine' && e.id === seg1.segment.id && e.text === 'At today’s meeting, regarding the new design,'));
    assert.ok(events.some(e => e.type === 'translation' && e.done === true && e.text === 'we decided not to present it.'));
    assert.equal(speech.recentWindow.find(w => w.id === seg1.segment.id).translation, 'At today’s meeting, regarding the new design,');
  } finally {
    speech.dispose();
  }
});

test('summarizeConversation calls Gemini generateContent and returns structured summary JSON', async () => {
  let capturedUrl = '';
  let capturedBody = null;
  const summary = await summarizeConversation({
    source: 'ko',
    target: 'en',
    model: 'gemini-3.5-flash-lite',
    key: 'gem-key',
    segments: [
      { text: '오늘 디자인을 확정합시다.', translation: 'Let us finalize the design today.', speaker: 0, language: 'ko', start: 1 },
      { text: '좋아요, 내일까지 공유할게요.', translation: 'Sounds good, I will share it by tomorrow.', speaker: 1, language: 'ko', start: 5 },
    ],
    fetchImpl: async (url, options) => {
      capturedUrl = url;
      assert.equal(options.headers['x-goog-api-key'], 'gem-key');
      capturedBody = JSON.parse(options.body);
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: '```json\n{"title":"Design Finalization","overview":"Speakers agreed to finalize the design and share it tomorrow.","keyPoints":["Finalize design today"],"actionItems":["Share design by tomorrow"]}\n```',
            }],
          },
        }],
      }));
    },
  });

  assert.match(capturedUrl, /gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(capturedBody.generationConfig.responseMimeType, 'application/json');
  assert.equal(summary.status, 'ready');
  assert.equal(summary.title, 'Design Finalization');
  assert.match(summary.overview, /finalize the design/i);
  assert.deepEqual(summary.keyPoints, ['Finalize design today']);
  assert.deepEqual(summary.actionItems, ['Share design by tomorrow']);
  assert.deepEqual(summary.languages, ['Korean', 'English']);

  await assert.rejects(
    summarizeConversation({ segments: [{ text: 'hi' }], target: 'en', key: '' }),
    /Gemini API key/,
  );
  await assert.rejects(
    summarizeConversation({
      segments: [{ text: 'hi' }],
      target: 'en',
      key: 'gem-key',
      retryDelayMs: 10,
      fallbackModels: [],
      fetchImpl: async () => new Response('', { status: 429 }),
    }),
    /rate limit/,
  );
});

test('summarizeConversation retries 503 busy errors and falls back to secondary Gemini models', async () => {
  const attemptedModels = [];
  const summary = await summarizeConversation({
    segments: [{ text: 'Xin chào', translation: 'Hello', start: 0, language: 'vi', speaker: 0 }],
    source: 'vi',
    target: 'en',
    model: 'gemini-3.5-flash-lite',
    key: 'gem-key',
    retryDelayMs: 10,
    fallbackModels: ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash'],
    fetchImpl: async url => {
      const match = /models\/([^:]+):generateContent/.exec(String(url));
      const requestedModel = decodeURIComponent(match?.[1] || '');
      attemptedModels.push(requestedModel);
      if (attemptedModels.length <= 2) {
        return new Response(JSON.stringify({ error: { message: 'Model overloaded' } }), { status: 503 });
      }
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                title: 'Greeting exchange',
                overview: 'A brief greeting in Vietnamese translated to English.',
                keyPoints: ['Initial hello exchanged'],
                actionItems: [],
              }),
            }],
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  assert.deepEqual(attemptedModels, [
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.6-flash',
  ]);
  assert.equal(summary.title, 'Greeting exchange');
  assert.deepEqual(summary.keyPoints, ['Initial hello exchanged']);
});

test('summarizeConversation supports brief, standard, and detailed levels with tailored tokens, prompts, and structured sections', async () => {
  assert.equal(DEFAULT_SUMMARY_LEVEL, 'standard');
  assert.equal(normalizeSummaryLevel('DETAILED'), 'detailed');
  assert.equal(normalizeSummaryLevel('unknown'), 'standard');
  assert.equal(normalizeSettings({}).summaryLevel, 'standard');
  assert.equal(normalizeSettings({ summaryLevel: 'detailed' }).summaryLevel, 'detailed');
  assert.equal(SUMMARY_LEVELS.brief.maxOutputTokens, 1536);
  assert.equal(SUMMARY_LEVELS.standard.maxOutputTokens, 4096);
  assert.equal(SUMMARY_LEVELS.detailed.maxOutputTokens, 8192);

  const captured = [];
  const makeFetch = level => async (_url, options) => {
    const body = JSON.parse(options.body);
    captured.push({ level, maxOutputTokens: body.generationConfig.maxOutputTokens, system: body.systemInstruction.parts[0].text });
    return new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              title: `${level} Meeting Summary`,
              overview: `Paragraph one for ${level}.\n\nParagraph two for ${level}.`,
              sections: [
                { heading: 'Architecture', timeRange: '00:00 – 04:30', summary: 'Reviewed services.', bullets: ['Cut latency by 40%'] },
                { heading: 'Rollout', timeRange: '04:30 – 09:00', summary: 'Planned phased launch.', bullets: ['Start beta Friday'] },
              ],
              keyPoints: ['Latency cut', 'Beta Friday'],
              actionItems: ['Publish rollout doc by Thursday'],
              openQuestions: ['Should EU region launch in phase 1?'],
            }),
          }],
        },
      }],
    }));
  };

  const segments = [
    { text: '지연 시간을 40% 줄였어요.', translation: 'We cut latency by 40%.', speaker: 0, language: 'ko', start: 0 },
    { text: '금요일에 베타를 시작할까요?', translation: 'Shall we start beta on Friday?', speaker: 1, language: 'ko', start: 270 },
  ];

  const brief = await summarizeConversation({ segments, source: 'ko', target: 'en', level: 'brief', key: 'k', fetchImpl: makeFetch('brief') });
  const standard = await summarizeConversation({ segments, source: 'ko', target: 'en', level: 'standard', key: 'k', fetchImpl: makeFetch('standard') });
  const detailed = await summarizeConversation({ segments, source: 'ko', target: 'en', level: 'detailed', key: 'k', fetchImpl: makeFetch('detailed') });

  assert.equal(captured[0].maxOutputTokens, 1536);
  assert.equal(captured[1].maxOutputTokens, 4096);
  assert.equal(captured[2].maxOutputTokens, 8192);
  assert.match(captured[2].system, /ALL substantive content/i);

  assert.equal(brief.level, 'brief');
  assert.deepEqual(brief.sections, []);
  assert.deepEqual(brief.openQuestions, []);

  assert.equal(standard.level, 'standard');
  assert.equal(standard.sections.length, 2);
  assert.deepEqual(standard.openQuestions, ['Should EU region launch in phase 1?']);

  assert.equal(detailed.level, 'detailed');
  assert.equal(detailed.sections.length, 2);
  assert.equal(detailed.sections[0].timeRange, '00:00 – 04:30');
  assert.deepEqual(detailed.sections[0].bullets, ['Cut latency by 40%']);
});

test('summarizeConversation preserves transcripts beyond 24k chars without truncation', async () => {
  const segments = [];
  for (let i = 0; i < 120; i++) {
    segments.push({
      text: `세그먼트 ${i} ` + '내용 '.repeat(60),
      translation: `Segment ${i} ` + 'details '.repeat(25) + (i === 119 ? 'FINAL_ENDING_MARKER_999' : ''),
      speaker: i % 2,
      language: 'ko',
      start: i * 10,
    });
  }
  let sentTranscript = '';
  const result = await summarizeConversation({
    segments,
    source: 'ko',
    target: 'en',
    level: 'detailed',
    key: 'k',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      sentTranscript = body.contents[0].parts[0].text;
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                title: 'Long Session',
                overview: 'Covered all 120 segments.',
                sections: [{ heading: 'Closing', timeRange: '19:50 – 20:00', summary: 'Reached ending marker.', bullets: [] }],
                keyPoints: ['Reached segment 119'],
                actionItems: [],
                openQuestions: [],
              }),
            }],
          },
        }],
      }));
    },
  });

  assert.ok(sentTranscript.length > 24000, `expected > 24k chars, got ${sentTranscript.length}`);
  assert.match(sentTranscript, /FINAL_ENDING_MARKER_999/);
  assert.equal(result.status, 'ready');
});

test('summarizeConversation uses hierarchical map-reduce when transcript exceeds maxTranscriptChars', async () => {
  const calls = [];
  const segments = Array.from({ length: 10 }, (_, idx) => ({
    text: `Part ${idx} original speech text repeating to grow size cleanly. `.repeat(4),
    translation: `Part ${idx} translated marker END_PART_${idx}. `.repeat(4),
    speaker: idx % 2,
    language: 'ko',
    start: idx * 60,
  }));

  const summary = await summarizeConversation({
    segments,
    source: 'ko',
    target: 'en',
    level: 'detailed',
    key: 'k',
    maxTranscriptChars: 800,
    chunkTargetChars: 550,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      const userText = body.contents[0].parts[0].text;
      calls.push(userText);
      if (userText.startsWith('Transcript part ')) {
        return new Response(JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  partSummary: `Extracted notes for ${userText.slice(0, 24)}`,
                  sections: [{ heading: 'Chunk Topic', timeRange: '00:00 – 01:00', summary: 'Key facts.', bullets: ['Fact A'] }],
                  keyPoints: ['Point from chunk'],
                  actionItems: ['Action from chunk'],
                  openQuestions: ['Question from chunk'],
                }),
              }],
            },
          }],
        }));
      }
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                title: 'Marathon Meeting',
                overview: 'Synthesized every part chronologically.',
                sections: [{ heading: 'Full Synthesis', timeRange: '00:00 – 10:00', summary: 'Combined all chunks.', bullets: ['All parts included'] }],
                keyPoints: ['Complete coverage'],
                actionItems: ['Follow up on chunk actions'],
                openQuestions: ['Resolve chunk questions'],
              }),
            }],
          },
        }],
      }));
    },
  });

  const mapCalls = calls.filter(t => t.startsWith('Transcript part '));
  const reduceCalls = calls.filter(t => t.startsWith('Chronological notes '));
  assert.ok(mapCalls.length >= 2, `expected >= 2 map calls, got ${mapCalls.length}`);
  assert.equal(reduceCalls.length, 1);
  assert.match(mapCalls.at(-1), /END_PART_9/);
  assert.equal(summary.title, 'Marathon Meeting');
  assert.equal(summary.sections.length, 1);
  assert.deepEqual(summary.openQuestions, ['Resolve chunk questions']);
});

test('exports preserve language labels and omit incomplete translations from subtitles', () => {
  const rows = [
    { text: '안녕', translation: 'Hello', target: 'en', start: 1, end: 2, done: true, speaker: 0 },
    { text: 'incomplete', translation: 'partial', target: 'en', start: 4, end: 5, done: false, speaker: 1 },
  ];
  assert.match(exportTranscript(rows, 'txt'), /English: Hello/);
  assert.match(exportTranscript(rows, 'txt'), /partial \[incomplete\]/);
  assert.equal(exportTranscript(rows, 'srt'), '1\n00:00:01,000 --> 00:00:02,000\nHello\n');
  assert.equal(JSON.parse(exportTranscript(rows, 'json')).segments[0].text, '안녕');
});

test('Gemini Live degrades to minimal setup without falling back to Gemini Audio when extended setup is rejected', async () => {
  const sockets = [];
  class MinimalOnlySocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      this.bufferedAmount = 0;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => this.emit('open'));
    }
    send(raw) {
      const parsed = JSON.parse(raw);
      this.sent.push(parsed);
      if (parsed.setup) {
        if (parsed.setup.realtimeInputConfig || parsed.setup.inputAudioTranscription?.mode) {
          queueMicrotask(() => this.emit('message', JSON.stringify({ error: { message: 'Unsupported setup field' } })));
        } else {
          queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
        }
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; }
  }

  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite' },
    { gemini: 'gem-key' },
    e => events.push(e),
    { WebSocketImpl: MinimalOnlySocket },
  );

  try {
    await speech.start(16000, 0);
    assert.equal(speech.provider(), 'gemini-live');
    assert.equal(speech.liveMinimalSetup, true);
    assert.equal(sockets.length, 2);
    assert.deepEqual(sockets[1].sent[0].setup.inputAudioTranscription, {});
    assert.equal(sockets[1].sent[0].setup.realtimeInputConfig, undefined);
    assert.ok(events.some(e => e.type === 'connected' && e.provider === 'gemini-live'));
  } finally {
    speech.dispose();
  }
});

test('Gemini Live handles combined frames, auto-commits sentences, strips leading punctuation, and avoids duplicate on idle+turnComplete', async () => {
  const sockets = [];
  class FakeLiveSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      this.bufferedAmount = 0;
      sockets.push(this);
      queueMicrotask(() => this.emit('open'));
    }
    send(raw) {
      const parsed = JSON.parse(raw);
      if (parsed.setup) queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'vi', target: 'en', liveInterval: 0 },
    { gemini: 'gem-key' },
    e => events.push(e),
    {
      WebSocketImpl: FakeLiveSocket,
      fetchImpl: async () => fakeStream([{ candidates: [{ content: { parts: [{ text: 'Translated' }] }, finishReason: 'STOP' }] }]),
      liveIdlePunctMs: 25,
      liveIdleNoPunctMs: 40,
      paragraphMerge: false,
    },
  );

  try {
    await speech.start(16000, 0);

    // 1. Continuous text with a completed sentence + combined interimInputTranscription.
    sockets[0].emit('message', JSON.stringify({
      serverContent: {
        inputTranscription: { text: 'Xin chào các bạn. Tôi đang' },
        interimInputTranscription: { text: 'nói' },
      },
    }));
    await tick();

    const finals1 = events.filter(e => e.type === 'segment' && e.segment.final);
    const interims1 = events.filter(e => e.type === 'segment' && !e.segment.final);
    assert.equal(finals1.length, 1);
    assert.equal(finals1[0].segment.text, 'Xin chào các bạn.');
    assert.equal(interims1.at(-1).segment.text, 'Tôi đang nói');

    // 2. Cumulative update finishing that clause -> idle finalize -> turnComplete should not duplicate.
    sockets[0].emit('message', JSON.stringify({
      serverContent: {
        inputTranscription: { text: 'Xin chào các bạn. Tôi đang kiểm tra micro.' },
      },
    }));
    await new Promise(resolve => setTimeout(resolve, 45));
    await tick();

    const finals2 = events.filter(e => e.type === 'segment' && e.segment.final);
    assert.equal(finals2.length, 2);
    assert.equal(finals2[1].segment.text, 'Tôi đang kiểm tra micro.');

    // turnComplete arrives right after idle finalize -> no duplicate caption.
    sockets[0].emit('message', JSON.stringify({ serverContent: { turnComplete: true } }));
    await tick();
    assert.equal(events.filter(e => e.type === 'segment' && e.segment.final).length, 2);

    // 3. New turn starting with orphaned leading period strips the leading punctuation.
    sockets[0].emit('message', JSON.stringify({
      serverContent: {
        inputTranscription: { text: '. Không liên quan đâu.', finished: true },
      },
    }));
    await tick();
    const finals3 = events.filter(e => e.type === 'segment' && e.segment.final);
    assert.equal(finals3.length, 3);
    assert.equal(finals3[2].segment.text, 'Không liên quan đâu.');
  } finally {
    speech.dispose();
  }
});

test('Gemini Live buffers PCM audio during reconnect and flushes after setupComplete', async () => {
  const sockets = [];
  let delaySecondSetup = false;
  let triggerSecondSetup = null;
  class ReconnectSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      this.bufferedAmount = 0;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => this.emit('open'));
    }
    send(raw) {
      const parsed = JSON.parse(raw);
      this.sent.push(parsed);
      if (parsed.setup) {
        if (delaySecondSetup && sockets.length === 2) {
          triggerSecondSetup = () => this.emit('message', JSON.stringify({ setupComplete: {} }));
        } else {
          queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
        }
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'en', liveInterval: 0 },
    { gemini: 'gem-key' },
    () => {},
    { WebSocketImpl: ReconnectSocket },
  );

  try {
    await speech.start(16000, 0);
    delaySecondSetup = true;
    const switchPromise = speech.setSource('vi');
    await tick();

    // Audio arriving while second socket is still connecting/reconnecting should be buffered.
    assert.equal(speech.reconnecting, true);
    speech.audio(makeSpeechPcm(64));
    speech.audio(makeSpeechPcm(64));
    assert.equal(speech.livePendingAudio.length, 2);

    triggerSecondSetup();
    await switchPromise;
    await tick();

    assert.equal(speech.reconnecting, false);
    assert.equal(speech.livePendingAudio.length, 0);
    const audioFrames = sockets[1].sent.filter(item => item.realtimeInput?.audio);
    assert.equal(audioFrames.length, 2);
    assert.deepEqual(sockets[1].sent[0].setup.inputAudioTranscription.languageCodes, ['vi-VN']);
  } finally {
    speech.dispose();
  }
});

test('Gemini Audio runUtterance retries transient 503 using fallback model instead of dropping speech', async () => {
  const attemptedModels = [];
  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite' },
    { gemini: 'gem-key' },
    e => events.push(e),
    {
      sttRetryDelayMs: 10,
      fetchImpl: async url => {
        const match = /models\/([^:]+):streamGenerateContent/.exec(String(url));
        attemptedModels.push(decodeURIComponent(match?.[1] || ''));
        if (attemptedModels.length === 1) {
          return new Response('', { status: 503 });
        }
        return fakeStream([
          { candidates: [{ content: { parts: [{ text: 'LANG: ko\nORIG: 네, 알겠습니다\nTRANS: Yes, understood' }] }, finishReason: 'STOP' }] },
        ]);
      },
    },
  );

  try {
    await speech.start(16000, 0);
    speech.audio(makeSpeechPcm(400));
    speech.audio(makeSilencePcm(600));
    await speech.waitForStt();

    assert.deepEqual(attemptedModels, ['gemini-3.5-flash-lite', 'gemini-3.6-flash']);
    assert.ok(!events.some(e => e.type === 'notice' && /busy/i.test(e.message)));
    assert.ok(events.some(e => e.type === 'segment' && e.segment.final && e.segment.text === '네, 알겠습니다'));
    assert.ok(events.some(e => e.type === 'translation' && e.done && e.text === 'Yes, understood'));
  } finally {
    speech.dispose();
  }
});

test('findLiveSentenceSplit splits long unpunctuated Korean clauses at natural connectives while preserving English abbreviations', () => {
  const koRunOn = '요새 뭔가 근데 약간 나는 조금 다들 주사 맞아 가지고 그러는 거긴 하지만 그래도 한 번씩 사람들 많은 데 가면 아직 이래도 되나 싶어';
  const split = findLiveSentenceSplit(koRunOn);
  assert.ok(split, 'expected Korean clause split at connective');
  const first = koRunOn.slice(0, split.endIndex);
  const rest = koRunOn.slice(split.nextStart);
  assert.match(first, /하지만$/);
  assert.match(rest, /^그래도 한 번씩/);

  assert.equal(findLiveSentenceSplit('Dr. Kim went to Mt. Hallasan at 3.5 km away.'), null);
  const multi = findLiveSentenceSplit('Dr. Kim arrived early. Everyone greeted him warmly.');
  assert.ok(multi);
  assert.equal('Dr. Kim arrived early. Everyone greeted him warmly.'.slice(0, multi.endIndex), 'Dr. Kim arrived early.');
});

test('parseRefinedTranslationStream normalizes bracketed or quoted chunk IDs', () => {
  const validIds = new Set(['seg-1', 'seg-2']);
  const parsed = parseRefinedTranslationStream(
    'CURRENT: we decided not to buy it.\nREFINE [seg-1]: Yesterday at the market,\nREFINE <seg-2>: the red jacket',
    validIds,
    true,
  );
  assert.equal(parsed.text, 'we decided not to buy it.');
  assert.deepEqual(parsed.refinements, [
    { id: 'seg-1', text: 'Yesterday at the market,' },
    { id: 'seg-2', text: 'the red jacket' },
  ]);
});

test('SpeechSession TranslationQueue immediately switches to secondary Gemini model on 429/503 without stalling', async () => {
  class InstantSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      this.bufferedAmount = 0;
      queueMicrotask(() => this.emit('open'));
    }
    send(raw) {
      if (JSON.parse(raw).setup) queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  const modelsCalled = [];
  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'vi', model: 'gemini-3.5-flash-lite', liveInterval: 0 },
    { gemini: 'gem-key' },
    e => events.push(e),
    {
      WebSocketImpl: InstantSocket,
      fetchImpl: async url => {
        const m = /models\/([^:]+):streamGenerateContent/.exec(String(url));
        const modelName = decodeURIComponent(m?.[1] || '');
        modelsCalled.push(modelName);
        if (modelsCalled.length === 1) {
          return new Response('', { status: 429, headers: { 'retry-after': '12' } });
        }
        if (modelsCalled.length === 2) {
          return new Response('', { status: 404 });
        }
        return fakeStream([{ candidates: [{ content: { parts: [{ text: 'Xin chào' }] }, finishReason: 'STOP' }] }]);
      },
    },
  );
  speech.queue.fallbackRetryMs = 20;

  try {
    await speech.start(16000, 0);
    speech.socket.emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '안녕하세요', finished: true } } }));
    await new Promise(resolve => setTimeout(resolve, 110));
    await tick();

    assert.deepEqual(modelsCalled, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite']);
    assert.equal(speech.queue.cooldownUntil, 0);
    assert.ok(!events.some(e => e.type === 'translation-error'));
    assert.ok(events.some(e => e.type === 'translation' && e.done === true && e.text === 'Xin chào'));
  } finally {
    speech.dispose();
  }
});

test('TranslationQueue preserves chronological order when retrying a failed finalized caption ahead of newer queued captions', async () => {
  const executed = [];
  const events = [];
  const queue = new TranslationQueue(
    async job => {
      executed.push(`${job.id}#${job.attempt}`);
      if (job.id === 'seg-A' && job.attempt === 0) {
        const err = new Error('transient');
        err.retryable = true;
        err.retryAfterMs = 15;
        throw err;
      }
      await new Promise(r => setTimeout(r, 25));
      return `ok-${job.id}`;
    },
    event => events.push(event),
    2,
    { maxActiveFinal: 1, maxRateLimitRetries: 2, usesModelFallback: true, fallbackRetryMs: 15 },
  );

  try {
    queue.submit({ id: 'seg-A', text: 'first', final: true, target: 'en' });
    await tick(); // seg-A#0 throws immediately, schedules seg-A#1 retry in 15ms; activeFinal returns to 0
    // Submit seg-B (starts running immediately) and seg-C (queued behind seg-B with higher order than seg-A)
    queue.submit({ id: 'seg-B', text: 'second', final: true, target: 'en' });
    queue.submit({ id: 'seg-C', text: 'third', final: true, target: 'en' });
    await new Promise(resolve => setTimeout(resolve, 130));
    await tick();

    assert.deepEqual(executed, ['seg-A#0', 'seg-B#0', 'seg-A#1', 'seg-C#0']);
    assert.equal(events.filter(e => e.type === 'translation' && e.done).length, 3);
  } finally {
    queue.dispose();
  }
});

test('filterNonSpeechTranscript strips music/noise tags and rejects pure non-speech or music hallucinations', () => {
  assert.equal(filterNonSpeechTranscript('[music]'), '');
  assert.equal(filterNonSpeechTranscript('(music)'), '');
  assert.equal(filterNonSpeechTranscript('[음악] ♪ ♫'), '');
  assert.equal(filterNonSpeechTranscript('(음악) [applause] [laughter] [background noise] [silence]'), '');
  assert.equal(filterNonSpeechTranscript('라 라 라 라'), '');
  assert.equal(filterNonSpeechTranscript('라라라라'), '');
  assert.equal(filterNonSpeechTranscript('la la la la'), '');
  assert.equal(filterNonSpeechTranscript('...'), '');
  assert.equal(filterNonSpeechTranscript('[music] 안녕하세요, 반갑습니다. ♪'), '안녕하세요, 반갑습니다.');
  assert.equal(filterNonSpeechTranscript('(음악) 오늘 회의를 시작할게요.'), '오늘 회의를 시작할게요.');
  assert.equal(filterNonSpeechTranscript('네, 맞아요. 정말 좋네요.'), '네, 맞아요. 정말 좋네요.');
});

test('ModelHealthTracker skips cooled-down and unavailable models and recovers after cooldown or success', () => {
  const tracker = new ModelHealthTracker({ cooldownMs: 45000 });
  const t0 = 100000;

  assert.equal(tracker.pickModel('gemini-3.5-flash-lite', 0, t0), 'gemini-3.5-flash-lite');

  tracker.markFailure('gemini-3.5-flash-lite', { status: 429 }, t0);
  assert.equal(tracker.pickModel('gemini-3.5-flash-lite', 0, t0 + 1000), 'gemini-3.1-flash-lite');

  // After 45s cooldown, primary model is eligible again.
  assert.equal(tracker.pickModel('gemini-3.5-flash-lite', 0, t0 + 45000), 'gemini-3.5-flash-lite');

  // 404 permanently skips the model.
  tracker.markFailure('gemini-3.1-flash-lite', { status: 404, modelUnavailable: true }, t0);
  assert.equal(tracker.pickModel('gemini-3.5-flash-lite', 0, t0 + 1000), 'gemini-2.5-flash-lite');

  // TimeoutError applies temporary cooldown; markSuccess clears it immediately.
  const timeoutErr = new Error('timed out');
  timeoutErr.name = 'TimeoutError';
  tracker.markFailure('gemini-2.5-flash-lite', timeoutErr, t0);
  assert.equal(tracker.pickModel('gemini-3.5-flash-lite', 0, t0 + 1000), 'gemini-3.6-flash');
  tracker.markSuccess('gemini-2.5-flash-lite');
  assert.equal(tracker.pickModel('gemini-3.5-flash-lite', 0, t0 + 1000), 'gemini-2.5-flash-lite');

  // Graceful fallback when all models are in cooldown.
  tracker.markFailure('gemini-3.5-flash-lite', { status: 503 }, t0);
  tracker.markFailure('gemini-2.5-flash-lite', { status: 503 }, t0 + 5000);
  tracker.markFailure('gemini-3.6-flash', { status: 503 }, t0 + 10000);
  assert.equal(tracker.pickModel('gemini-3.5-flash-lite', 0, t0 + 12000), 'gemini-3.5-flash-lite');
});

test('translate enforces firstByteTimeoutMs and uses 512 maxOutputTokens when refineContext is false', async () => {
  let capturedMaxTokens = null;
  const ok = await translate({
    text: '안녕',
    source: 'ko',
    target: 'en',
    refineContext: false,
    key: 'gem-key',
    timeoutMs: 9000,
    firstByteTimeoutMs: 500,
    fetchImpl: async (_url, options) => {
      capturedMaxTokens = JSON.parse(options.body).generationConfig.maxOutputTokens;
      return fakeStream([{ candidates: [{ content: { parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }] }]);
    },
  });
  assert.equal(ok, 'Hello');
  assert.equal(capturedMaxTokens, 512);

  // Fetch hanging past firstByteTimeoutMs rejects with retryable TimeoutError (150ms retry).
  await assert.rejects(
    translate({
      text: '안녕',
      source: 'ko',
      target: 'en',
      key: 'gem-key',
      timeoutMs: 5000,
      firstByteTimeoutMs: 40,
      fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      }),
    }),
    err => err.name === 'TimeoutError' && err.retryable === true && err.retryAfterMs === 150,
  );

  // SSE body stalling before first chunk also rejects with TimeoutError (150ms retry).
  await assert.rejects(
    translate({
      text: '안녕',
      source: 'ko',
      target: 'en',
      key: 'gem-key',
      timeoutMs: 5000,
      firstByteTimeoutMs: 40,
      fetchImpl: async (_url, options) => {
        const stalled = new ReadableStream({
          start(controller) {
            options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
          },
        });
        return new Response(stalled, { headers: { 'content-type': 'text/event-stream' } });
      },
    }),
    err => err.name === 'TimeoutError' && err.retryable === true && err.retryAfterMs === 150,
  );
});

test('SpeechSession merges consecutive sentences into cohesive paragraphs with committedText/liveText and seals on gap/max/pause/speaker', async () => {
  class InstantSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      this.bufferedAmount = 0;
      queueMicrotask(() => this.emit('open'));
    }
    send(raw) {
      if (JSON.parse(raw).setup) queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  let calls = 0;
  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite', liveInterval: 0, refineContext: false },
    { gemini: 'gem-key' },
    e => events.push(e),
    {
      WebSocketImpl: InstantSocket,
      paragraphGapMs: 150,
      paragraphMaxWeightedChars: 35,
      fetchImpl: async () => {
        calls++;
        const n = calls;
        if (n === 1) {
          return fakeStream([{ candidates: [{ content: { parts: [{ text: 'Hello.' }] }, finishReason: 'STOP' }] }]);
        }
        if (n === 2) {
          return fakeStream([
            { candidates: [{ content: { parts: [{ text: 'How ' }] } }] },
            { candidates: [{ content: { parts: [{ text: 'are you?' }] }, finishReason: 'STOP' }] },
          ]);
        }
        return fakeStream([{ candidates: [{ content: { parts: [{ text: 'Next paragraph.' }] }, finishReason: 'STOP' }] }]);
      },
    },
  );

  const waitFor = async (predicate, maxMs = 500) => {
    const start = Date.now();
    while (!predicate() && Date.now() - start < maxMs) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };

  try {
    await speech.start(16000, 0);

    // Pure music tag is filtered out completely.
    speech.socket.emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '[음악] ♪', finished: true } } }));
    await tick();
    assert.equal(events.filter(e => e.type === 'segment').length, 0);

    // Sentence 1 creates paragraph 1.
    speech.socket.emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '안녕하세요.', finished: true } } }));
    await waitFor(() => events.some(e => e.type === 'translation' && e.done === true));

    const p1Seg1 = events.filter(e => e.type === 'segment' && e.segment.final).at(-1).segment;
    assert.equal(p1Seg1.paragraphOpen, true);
    assert.equal(p1Seg1.text, '안녕하세요.');

    // Sentence 2 merges into the SAME paragraph id, locking committedText while liveText streams.
    speech.socket.emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '잘 지내요?', finished: true } } }));
    await waitFor(() => events.some(e => e.type === 'translation' && e.id === p1Seg1.id && e.done === true && e.text === 'Hello. How are you?'));

    const p1Seg2 = events.filter(e => e.type === 'segment' && e.segment.final).at(-1).segment;
    assert.equal(p1Seg2.id, p1Seg1.id);
    assert.equal(p1Seg2.text, '안녕하세요. 잘 지내요?');
    assert.ok(events.some(e => e.type === 'translation' && e.id === p1Seg1.id && e.committedText === 'Hello.' && e.liveText === 'How' && e.streaming === true));
    const p1Done = events.filter(e => e.type === 'translation' && e.id === p1Seg1.id && e.done === true).at(-1);
    assert.equal(p1Done.text, 'Hello. How are you?');
    assert.equal(p1Done.committedText, 'Hello. How are you?');
    assert.equal(p1Done.liveText, '');
    assert.equal(p1Done.streaming, false);

    // Silence gap seals paragraph 1.
    await new Promise(resolve => setTimeout(resolve, 200));
    const p1Sealed = events.filter(e => e.type === 'segment' && e.segment.id === p1Seg1.id).at(-1).segment;
    assert.equal(p1Sealed.paragraphOpen, false);

    // Sentence 3 starts a new paragraph and exceeds paragraphMaxWeightedChars (35) so it seals immediately.
    speech.socket.emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '오늘 회의에서 아주 중요한 이야기를 나눴습니다.', finished: true } } }));
    await waitFor(() => events.some(e => e.type === 'translation' && e.done === true && e.text === 'Next paragraph.'));
    const p2Seg = events.filter(e => e.type === 'segment' && e.segment.final).at(-1).segment;
    assert.notEqual(p2Seg.id, p1Seg1.id);
    assert.equal(p2Seg.paragraphOpen, false);
    assert.equal(calls, 3);
  } finally {
    speech.dispose();
  }

  // Deepgram speaker change seals active paragraph and pause() seals active paragraph.
  const dgEvents = [];
  const dg = new SpeechSession({ sttProvider: 'deepgram', target: 'en', liveInterval: 0 }, { gemini: 'g' }, e => dgEvents.push(e), { paragraphGapMs: 5000 });
  dg.queue.dispose();
  dg.queue = { submit() {}, cancel() {}, dispose() {} };
  dg.consume({
    type: 'Results', start: 0, duration: 2, is_final: true,
    channel: { alternatives: [{ transcript: 'First speaker. Second speaker.', words: [
      { word: 'first', punctuated_word: 'First', speaker: 0, start: 0, end: 0.5 },
      { word: 'speaker', punctuated_word: 'speaker.', speaker: 0, start: 0.5, end: 1 },
      { word: 'second', punctuated_word: 'Second', speaker: 1, start: 1, end: 1.5 },
      { word: 'speaker', punctuated_word: 'speaker.', speaker: 1, start: 1.5, end: 2 },
    ] }] },
  });
  const dgSegs = dgEvents.filter(e => e.type === 'segment');
  const uniqueIds = [...new Set(dgSegs.map(e => e.segment.id))];
  assert.equal(uniqueIds.length, 2);
  assert.equal(dgSegs.filter(e => e.segment.id === uniqueIds[0]).at(-1).segment.paragraphOpen, false);
  assert.equal(dgSegs.filter(e => e.segment.id === uniqueIds[1]).at(-1).segment.paragraphOpen, true);
  dg.pause();
  assert.equal(dgEvents.filter(e => e.type === 'segment' && e.segment.id === uniqueIds[1]).at(-1).segment.paragraphOpen, false);
  dg.dispose();
});

test('Hybrid dual-model polishes sealed paragraphs with polishModel and cools down silently on 503', async () => {
  class InstantLiveSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; queueMicrotask(() => this.emit('open')); }
    send(raw) { if (JSON.parse(raw).setup) queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} }))); }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  const calls = [];
  const events = [];
  let failPolish = false;
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite', polishModel: 'gemini-3.8-flash', liveInterval: 0, refineContext: true },
    { gemini: 'gem-key' },
    e => events.push(e),
    {
      WebSocketImpl: InstantLiveSocket,
      paragraphGapMs: 0,
      fetchImpl: async url => {
        const u = String(url);
        if (u.includes('streamGenerateContent')) {
          calls.push({ type: 'live', model: /models\/([^:]+)/.exec(u)[1] });
          return fakeStream([{ candidates: [{ content: { parts: [{ text: 'I exited the car briefly and got caught.' }] }, finishReason: 'STOP' }] }]);
        }
        calls.push({ type: 'polish', model: /models\/([^:]+)/.exec(u)[1] });
        if (failPolish) return new Response('', { status: 503 });
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'I stepped out of the car for a second and got ticketed.' }] }, finishReason: 'STOP' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    },
  );

  try {
    await speech.start(16000, 0);
    speech.socket.emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '사진 찍는다고 잠깐 차에서 내렸는데 내가 단속에 걸렸어.', finished: true } } }));
    await new Promise(resolve => setTimeout(resolve, 40));
    speech.sealActiveParagraph(true);
    await new Promise(resolve => setTimeout(resolve, 60));

    assert.ok(calls.some(c => c.type === 'live' && c.model === 'gemini-3.5-flash-lite'));
    assert.ok(calls.some(c => c.type === 'polish' && c.model === 'gemini-3.8-flash'));
    const refined = events.find(e => e.type === 'translation-refine' && e.refined === true);
    assert.ok(refined);
    assert.equal(refined.text, 'I stepped out of the car for a second and got ticketed.');
    assert.ok(!events.some(e => e.type === 'translation-error'));

    failPolish = true;
    speech.socket.emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '두 번째 문장도 잘 번역해 줘서 정말 고마워요.', finished: true } } }));
    await new Promise(resolve => setTimeout(resolve, 40));
    speech.sealActiveParagraph(true);
    await new Promise(resolve => setTimeout(resolve, 60));

    assert.ok((speech.modelHealth.cooldownUntil.get('gemini-3.8-flash') || 0) > Date.now());
    assert.ok(!events.some(e => e.type === 'translation-error'));
  } finally {
    speech.dispose();
  }
});

test('Gemini Live dedupe guard drops late duplicate echo paragraphs while keeping short affirmations', () => {
  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite', liveInterval: 0 },
    { gemini: 'gem-key' },
    e => events.push(e),
    { paragraphMerge: false, liveDedupeWindowMs: 8000 },
  );
  speech.queue.dispose();
  speech.queue = { submit() {}, cancel() {}, dispose() {} };

  try {
    speech.commitLiveSegment('번호판 가린 거 사진 찍는다고 잠깐 차에서 내렸는데 내가 단속에 걸렸어.', 0, 3);
    speech.commitLiveSegment('번호판 가린 거 사진 찍는다고 잠깐 차에서 내렸는데 내가 단속에 걸렸어.', 3, 4);
    speech.commitLiveSegment('잠깐 차에서 내렸는데 내가 단속에 걸렸어.', 4, 5);
    speech.commitLiveSegment('네.', 5, 5.5);
    speech.commitLiveSegment('네.', 5.5, 6);

    const finals = events.filter(e => e.type === 'segment' && e.segment.final);
    assert.equal(finals.length, 3);
    assert.equal(finals[0].segment.text, '번호판 가린 거 사진 찍는다고 잠깐 차에서 내렸는데 내가 단속에 걸렸어.');
    assert.equal(finals[1].segment.text, '네.');
    assert.equal(finals[2].segment.text, '네.');
  } finally {
    speech.dispose();
  }
});

test('summarizeConversation defaults to gemini-3.8-flash and falls back to gemini-3.5-flash-lite', async () => {
  const modelsCalled = [];
  const summary = await summarizeConversation({
    segments: [{ text: '안녕하세요', translation: 'Hello', start: 0, language: 'ko' }],
    source: 'ko',
    target: 'en',
    key: 'gem-key',
    retryDelayMs: 0,
    fetchImpl: async url => {
      const m = decodeURIComponent(/models\/([^:]+):generateContent/.exec(String(url))[1]);
      modelsCalled.push(m);
      if (modelsCalled.length <= 2) return new Response('', { status: 503 });
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{ text: JSON.stringify({ title: 'Greeting', overview: 'A quick hello.', keyPoints: ['Said hello'], actionItems: [] }) }],
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.deepEqual(modelsCalled, ['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  assert.equal(summary.title, 'Greeting');
});

test('orphan fragment coalescing merges tiny fragments into next clause and drops stray 1-syllable noise', async () => {
  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite', liveInterval: 0 },
    { gemini: 'gem-key' },
    e => events.push(e),
    { paragraphMerge: true, orphanFlushMs: 40, paragraphGapMs: 5000 },
  );
  speech.queue.dispose();
  speech.queue = { submit() {}, cancel() {}, dispose() {} };

  try {
    // Tiny fragment "enway" buffers and prepends to next clause.
    assert.equal(speech.commitClause('enway', 0, 0.5), null);
    assert.equal(events.filter(e => e.type === 'segment').length, 0);
    speech.commitClause('지금 아직 안 오고 있어요.', 0.6, 2.0);
    const finals = events.filter(e => e.type === 'segment' && e.segment.final);
    assert.equal(finals.length, 1);
    assert.equal(finals[0].segment.text, 'enway 지금 아직 안 오고 있어요.');

    // Seal paragraph, then send stray 1-syllable noise "로" -> dropped on timeout flush.
    speech.sealActiveParagraph(true);
    const countBefore = events.filter(e => e.type === 'segment' && e.segment.final).length;
    assert.equal(speech.commitClause('로', 3, 3.2), null);
    await new Promise(resolve => setTimeout(resolve, 65));
    assert.equal(events.filter(e => e.type === 'segment' && e.segment.final).length, countBefore);
  } finally {
    speech.dispose();
  }
});

test('applyRefinement rejects cross-chunk bleed and adaptive paragraph seal extends unpunctuated pauses', async () => {
  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite', liveInterval: 0 },
    { gemini: 'gem-key' },
    e => events.push(e),
    { paragraphMerge: true, paragraphGapMs: 60 },
  );
  speech.queue.dispose();
  speech.queue = { submit() {}, cancel() {}, dispose() {} };

  try {
    speech.recentWindow.push({ id: 'c1', original: '짧은 문장이에요', translation: 'This is a short chunk translation.', target: 'en' });
    assert.equal(speech.applyRefinement('c1', 'This is a short chunk translation. And here is an entire extra sentence leaked from the next chunk that should never be allowed.', 'en'), false);
    assert.equal(speech.applyRefinement('c1', 'This is a refined short chunk.', 'en'), true);

    // Unpunctuated short paragraph stays open past paragraphGapMs (60ms) because of 2.2x grace window (132ms).
    speech.commitClause('여기 앞에 코너에', 0, 1);
    await new Promise(resolve => setTimeout(resolve, 90));
    assert.ok(speech.activeParagraph && !speech.activeParagraph.sealed);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(speech.activeParagraph, null);
  } finally {
    speech.dispose();
  }
});

test('long-conversation resilience suppresses interim/polish on 429, gates tiny interim deltas, and auto-reconnects Live socket', async () => {
  const sockets = [];
  class ReconnectSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; sockets.push(this); queueMicrotask(() => this.emit('open')); }
    send(raw) {
      if (typeof raw === 'string' && JSON.parse(raw).setup) {
        queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  let submitted = 0;
  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite', polishModel: 'gemini-3.8-flash', liveInterval: 1000, refineContext: true },
    { gemini: 'gem-key' },
    e => events.push(e),
    {
      WebSocketImpl: ReconnectSocket,
      fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '2' } }),
    },
  );
  const origSubmit = speech.queue.submit.bind(speech.queue);
  speech.queue.submit = (seg, ctx, att, ord) => {
    if (!seg.final) { submitted++; return; }
    return origSubmit(seg, ctx, att, ord);
  };

  try {
    await speech.start(16000, 0);
    assert.equal(sockets.length, 1);

    // Tiny interim (< 8 weighted chars) skipped.
    speech.maybeSubmitInterim({ id: 'i1', text: '로', final: false, target: 'en' });
    assert.equal(submitted, 0);

    // Valid interim submitted once, then +1 char delta skipped.
    speech.maybeSubmitInterim({ id: 'i1', text: '안녕하세요', final: false, target: 'en' });
    assert.equal(submitted, 1);
    speech.lastInterimAt = 0;
    speech.maybeSubmitInterim({ id: 'i1', text: '안녕하세요,', final: false, target: 'en' });
    assert.equal(submitted, 1);

    // Unexpected WebSocket close triggers auto-reconnect instead of stopping session.
    sockets[0].emit('close');
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(sockets.length, 2);
    assert.equal(speech.closed, false);
    assert.ok(!events.some(e => e.type === 'stopped'));

    // Hitting 429 suppresses interim & polish.
    speech.commitClause('지금 서버 상태를 확인해 볼게요.', 0, 2);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.ok(speech.interimSuppressedUntil > Date.now());
    assert.ok(speech.polishSuppressedUntil > Date.now());
  } finally {
    speech.dispose();
  }
});

test('parseCustomVocabulary deduplicates, trims, and injects into Gemini Live setup and translate prompt', async () => {
  assert.deepEqual(parseCustomVocabulary('  Kubernetes, 번호판\nkubernetes; Polyglot Live,  '), ['Kubernetes', '번호판', 'Polyglot Live']);

  const speech = new SpeechSession({ sttProvider: 'gemini-live', source: 'ko', target: 'en', noiseMode: 'voice-focus', customVocabulary: '번호판, Polyglot Live' }, { gemini: 'gem-key' }, () => {});
  const setupMsg = speech.buildGeminiLiveSetup(false);
  assert.equal(setupMsg.setup.inputAudioTranscription.mode, 'VERBATIM');
  assert.deepEqual(setupMsg.setup.inputAudioTranscription.customVocabulary, ['번호판', 'Polyglot Live']);
  assert.equal(setupMsg.setup.realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity, 'START_SENSITIVITY_LOW');
  assert.equal(setupMsg.setup.realtimeInputConfig.automaticActivityDetection.endOfSpeechSensitivity, 'END_SENSITIVITY_HIGH');
  speech.dispose();

  const rawSpeech = new SpeechSession({ sttProvider: 'gemini-live', source: 'ko', target: 'en', noiseMode: 'raw-dialogue' }, { gemini: 'gem-key' }, () => {});
  assert.equal(rawSpeech.buildGeminiLiveSetup(false).setup.realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity, 'START_SENSITIVITY_HIGH');
  rawSpeech.dispose();

  assert.equal(normalizeSettings({ noiseMode: 'far-field' }).noiseMode, 'far-field');
  const ffSpeech = new SpeechSession({ sttProvider: 'gemini-live', source: 'ko', target: 'en', noiseMode: 'far-field' }, { gemini: 'gem-key' }, () => {});
  const ffVad = ffSpeech.buildGeminiLiveSetup(false).setup.realtimeInputConfig.automaticActivityDetection;
  assert.equal(ffVad.startOfSpeechSensitivity, 'START_SENSITIVITY_HIGH');
  assert.equal(ffVad.prefixPaddingMs, 350);
  assert.equal(ffVad.silenceDurationMs, 750);
  ffSpeech.dispose();

  let sentSystemPrompt = '';
  const translated = await translate({
    text: '번호판을 확인하세요.',
    target: 'en',
    source: 'ko',
    customVocabulary: '번호판, Polyglot Live',
    key: 'gem-key',
    fetchImpl: async (_url, opts) => {
      sentSystemPrompt = JSON.parse(opts.body).systemInstruction.parts[0].text;
      return fakeStream([{ candidates: [{ content: { parts: [{ text: 'Please check the license plate.' }] }, finishReason: 'STOP' }] }]);
    },
  });
  assert.equal(translated, 'Please check the license plate.');
  assert.match(sentSystemPrompt, /Domain glossary/);
  assert.match(sentSystemPrompt, /Polyglot Live/);
});

test('computeStablePrefix implements LocalAgreement-2 and resets safely on negation revisions', () => {
  assert.equal(computeStablePrefix('I went to the park yesterday', 'I went to the park today', 2), 'I went to');
  assert.equal(computeStablePrefix('Short text', 'Short text here', 2), '');
  assert.equal(computeStablePrefix('今日は晴れです', '今日は晴れでした', 2), '今日は晴');

  const events = [];
  const speech = new SpeechSession({ source: 'ko', target: 'en', liveInterval: 0 }, { gemini: 'gem-key' }, e => events.push(e));
  try {
    speech.commitClause('안녕하세요.', 0, 1);
    speech.emitInterimTail('live-1', '나는 원래 디저트를 안 좋아했어', 1, 2, { submitToQueue: false });
    speech.activeParagraph.liveClauseId = 'live-1';
    speech.clauseToParagraph.set('live-1', speech.activeParagraph);
    speech.handleQueueEvent({ type: 'translation', id: 'live-1', target: 'en', text: 'I actually really liked desserts yesterday', done: false });
    speech.handleQueueEvent({ type: 'translation', id: 'live-1', target: 'en', text: 'I actually really liked desserts before', done: false });
    assert.equal(speech.activeParagraph.liveStablePrefix, 'I actually really');
    // Real negation flip contradicts prefix -> must reset so meaning is never corrupted.
    speech.handleQueueEvent({ type: 'translation', id: 'live-1', target: 'en', text: 'I actually did not like desserts at all', done: false });
    assert.equal(speech.activeParagraph.liveStablePrefix, '');
  } finally {
    speech.dispose();
  }
});

test('gemini-live-translate streams direct translation and appends trailing output without phantom source rows', async () => {
  const events = [];
  const sockets = [];
  class MockLiveTranslateSocket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      this.bufferedAmount = 0;
      this.sent = [];
      sockets.push(this);
      setImmediate(() => this.emit('open'));
    }
    send(payload) {
      this.sent.push(JSON.parse(payload));
      if (this.sent.length === 1) {
        setImmediate(() => this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} }))));
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; }
  }
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live-translate', source: 'ko', target: 'en', customVocabulary: '번호판' },
    { gemini: 'gem-key' },
    e => events.push(e),
    { WebSocketImpl: MockLiveTranslateSocket },
  );
  try {
    await speech.start(16000, 0);
    assert.equal(sockets[0].sent[0].setup.model, `models/${GEMINI_LIVE_TRANSLATE_MODEL}`);
    assert.deepEqual(sockets[0].sent[0].setup.generationConfig.responseModalities, ['AUDIO']);
    assert.ok(sockets[0].sent[0].setup.systemInstruction.parts[0].text.includes('번호판'));

    speech.consumeGeminiLive({
      serverContent: {
        inputTranscription: { text: '안녕하세요.' },
        outputTranscription: { text: 'Hello there, ' },
      },
    });
    speech.finalizeLiveTurn(false, 2);
    // Trailing English output arriving after source was committed must append to translation, NOT create a new source row.
    speech.consumeGeminiLive({
      serverContent: {
        outputTranscription: { text: 'Hello there, welcome!' },
        turnComplete: true,
      },
    });
    const segs = events.filter(e => e.type === 'segment');
    assert.ok(segs.every(s => !/Hello there/i.test(s.segment.text)));
    const finalTrans = events.filter(e => e.type === 'translation').at(-1);
    assert.ok(finalTrans.text.includes('Hello there,'));
    assert.equal(finalTrans.done, true);

    // Changing target language reconnects the live-translate socket.
    speech.setTarget('vi');
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(sockets.length, 2);
    assert.equal(sockets[1].sent[0].setup.generationConfig.translationConfig.targetLanguageCode, 'vi-VN');
  } finally {
    speech.dispose();
  }
});

test('soniox unified streaming handles original/translation tokens, diarization, <end> commit bypassing Gemini, and target reconnect', async () => {
  const events = [];
  const sockets = [];
  let fetchCalled = 0;
  class MockSonioxSocket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      this.bufferedAmount = 0;
      this.sent = [];
      sockets.push(this);
      setImmediate(() => this.emit('open'));
    }
    send(payload) { this.sent.push(payload); }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; }
  }
  const speech = new SpeechSession(
    { sttProvider: 'soniox', source: 'ko', target: 'en', customVocabulary: 'Kubernetes' },
    { soniox: 'sx-key' },
    e => events.push(e),
    { WebSocketImpl: MockSonioxSocket, fetchImpl: async () => { fetchCalled++; throw new Error('Should not call REST'); } },
  );
  try {
    await speech.start(16000, 0);
    const cfg = JSON.parse(sockets[0].sent[0]);
    assert.equal(cfg.model, 'stt-rt-v6');
    assert.deepEqual(cfg.translation, { type: 'one_way', target_language: 'en' });
    assert.deepEqual(cfg.context, { terms: ['Kubernetes'] });
    assert.equal(cfg.enable_speaker_diarization, true);

    speech.consumeSoniox({
      tokens: [
        { text: '안녕', is_final: true, translation_status: 'original', speaker: '1', language: 'ko', start_ms: 0, end_ms: 400 },
        { text: '하세요', is_final: true, translation_status: 'original', speaker: '1', language: 'ko', start_ms: 400, end_ms: 900 },
        { text: 'Hello', is_final: true, translation_status: 'translation' },
        { text: '<end>', is_final: true },
      ],
    });
    assert.equal(fetchCalled, 0);
    const seg = events.filter(e => e.type === 'segment').at(-1).segment;
    assert.equal(seg.text, '안녕하세요');
    assert.equal(seg.speaker, 0);
    assert.equal(seg.language, 'ko');
    const tr = events.filter(e => e.type === 'translation').at(-1);
    assert.equal(tr.text, 'Hello');
    assert.equal(tr.done, true);

    speech.setTarget('ja');
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(sockets.length, 2);
    assert.equal(JSON.parse(sockets[1].sent[0]).translation.target_language, 'ja');
  } finally {
    speech.dispose();
  }
});

test('default setup uses gemini-live, explicit gemini-live-translate cascades to gemini-live, and setLanguages performs a single reconnect', async () => {
  const defaults = normalizeSettings({});
  assert.equal(defaults.sttProvider, 'gemini-live');
  assert.equal(defaults.model, 'gemini-3.5-flash-lite');
  assert.equal(defaults.polishModel, 'gemini-3.8-flash');
  assert.equal(defaults.liveInterval, 1500);
  assert.equal(defaults.noiseMode, 'voice-focus');
  assert.equal(defaults.refineContext, true);
  assert.equal(defaults.remember, true);

  const sockets = [];
  const events = [];
  class FallbackSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; this.sent = []; sockets.push(this); setImmediate(() => this.emit('open')); }
    send(payload) {
      const msg = JSON.parse(payload);
      this.sent.push(msg);
      if (msg.setup?.model === `models/${GEMINI_LIVE_TRANSLATE_MODEL}`) {
        setImmediate(() => this.emit('message', Buffer.from(JSON.stringify({ error: { message: 'Model not enabled' } }))));
      } else if (msg.setup?.model === `models/${GEMINI_LIVE_STT_MODEL}`) {
        setImmediate(() => this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} }))));
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }
  const fb = new SpeechSession({ sttProvider: 'gemini-live-translate', source: 'ko', target: 'en' }, { gemini: 'gem-key' }, e => events.push(e), { WebSocketImpl: FallbackSocket });
  try {
    await fb.start(16000, 0);
    assert.equal(fb.provider(), 'gemini-live');
    assert.ok(events.some(e => e.type === 'notice' && /switched to Gemini Live Streaming/i.test(e.message)));
    assert.ok(events.some(e => e.type === 'connected' && e.provider === 'gemini-live'));
  } finally {
    fb.dispose();
  }

  const swapSockets = [];
  class SwapSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; this.sent = []; swapSockets.push(this); setImmediate(() => this.emit('open')); }
    send(payload) {
      const msg = JSON.parse(payload);
      this.sent.push(msg);
      if (msg.setup) setImmediate(() => this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} }))));
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; }
  }
  const lt = new SpeechSession({ sttProvider: 'gemini-live-translate', source: 'ko', target: 'en' }, { gemini: 'gem-key' }, () => {}, { WebSocketImpl: SwapSocket });
  try {
    await lt.start(16000, 0);
    assert.equal(swapSockets.length, 1);
    await lt.setLanguages('en', 'ko');
    assert.equal(swapSockets.length, 2);
    assert.equal(lt.settings.source, 'en');
    assert.equal(lt.settings.target, 'ko');
    assert.equal(swapSockets[1].sent[0].setup.generationConfig.translationConfig.targetLanguageCode, 'ko-KR');
  } finally {
    lt.dispose();
  }

  const liveSwapSockets = [];
  class LiveSwapSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; this.sent = []; liveSwapSockets.push(this); setImmediate(() => this.emit('open')); }
    send(payload) {
      const msg = JSON.parse(payload);
      this.sent.push(msg);
      if (msg.setup) setImmediate(() => this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} }))));
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; }
  }
  const sw = new SpeechSession({ source: 'ko', target: 'en' }, { gemini: 'gem-key' }, () => {}, { WebSocketImpl: LiveSwapSocket });
  try {
    await sw.start(16000, 0);
    assert.equal(sw.provider(), 'gemini-live');
    assert.equal(liveSwapSockets.length, 1);
    await sw.setLanguages('en', 'ko');
    assert.equal(liveSwapSockets.length, 2);
    assert.equal(sw.settings.source, 'en');
    assert.equal(sw.settings.target, 'ko');
    assert.deepEqual(liveSwapSockets[1].sent[0].setup.inputAudioTranscription.languageCodes, ['en-US']);
  } finally {
    sw.dispose();
  }
});

test('filterTranscriptForSource strips Thai/Devanagari/foreign hallucinations while preserving legitimate loanwords and auto mode', () => {
  const thaiMixed = filterTranscriptForSource('그날 아직도 ที่ อบ อุ่นจัง', 'ko');
  assert.equal(thaiMixed.text, '');
  assert.equal(thaiMixed.contaminated, true);

  const devMixed = filterTranscriptForSource('I टपका उनने मन 기적 소리 끊어진 밤에 고맙습니다', 'ko');
  assert.equal(devMixed.contaminated, true);
  assert.match(devMixed.text, /기적 소리/);
  assert.doesNotMatch(devMixed.text, /टपका|उनने|मन/);

  const frenchRepeat = filterTranscriptForSource('Attends, attends, attends.', 'ko');
  assert.equal(frenchRepeat.text, '');
  assert.equal(frenchRepeat.contaminated, true);

  const spanishHall = filterTranscriptForSource('Ay, yo ni me acuerdo yo,', 'ko');
  assert.equal(spanishHall.text, '');
  assert.equal(spanishHall.contaminated, true);

  const legitMixed = filterTranscriptForSource('오늘 Kubernetes API v1.0.0 배포할게요.', 'ko');
  assert.equal(legitMixed.text, '오늘 Kubernetes API v1.0.0 배포할게요.');
  assert.equal(legitMixed.contaminated, false);

  const okAck = filterTranscriptForSource('OK', 'ko');
  assert.equal(okAck.text, 'OK');
  assert.equal(okAck.contaminated, false);

  const autoMode = filterTranscriptForSource('ที่ อบ อุ่นจัง', 'auto');
  assert.equal(autoMode.text, 'ที่ อบ อุ่นจัง');
  assert.equal(autoMode.contaminated, false);

  // Real-world Scrum 261223 hallucinations: Japanese Kanji+Kana, Thai, Russian, Vietnamese, Spanish, Italian, Turkish.
  const jaPure = filterTranscriptForSource('藤原君でおそらく20代の男性ストリートを歩きながらまあタバコだとかフードだとかキッチンからポーズレトロっぽいものが何ができるかっていう部分でございます。', 'ko');
  assert.equal(jaPure.text, '');
  assert.equal(jaPure.contaminated, true);

  const jaMixed = filterTranscriptForSource('で、財務局は今1丁目が여 홍수 님과 도원 님한테 주신 내용인데 혹시 도원 님이 이거 공유할 만한 내용인지 확인해 주실 수 있나요?', 'ko');
  assert.equal(jaMixed.contaminated, true);
  assert.match(jaMixed.text, /홍수 님과 도원 님한테 주신 내용인데 혹시 도원 님이 이거 공유할 만한 내용인지 확인해 주실 수 있나요\?/);
  assert.doesNotMatch(jaMixed.text, /財務局|丁目|で|は|が/);

  const jaMixedHeavy = filterTranscriptForSource('で、財務局は今1丁目が여 홍수 님과 도원 님한테 주신 내용인데', 'ko');
  assert.equal(jaMixedHeavy.text, '');
  assert.equal(jaMixedHeavy.contaminated, true);

  const thaiClause = filterTranscriptForSource('คือสะสม ไป เรื่อยๆ เพราะ ว่า제시가 묶여져 있어 가지고', 'ko');
  assert.equal(thaiClause.text, '');
  assert.equal(thaiClause.contaminated, true);

  const ruMixed = filterTranscriptForSource('То есть ну да, действительно, 저희끼리 진행을 했던 거 같습니다.', 'ko');
  assert.equal(ruMixed.text, '');
  assert.equal(ruMixed.contaminated, true);

  const viMixed = filterTranscriptForSource('Ừ tháng thì mình chỉ có một cái là xuất được không được và 모비스', 'ko');
  assert.equal(viMixed.text, '');
  assert.equal(viMixed.contaminated, true);

  const esPure1 = filterTranscriptForSource('que tenemos nosotros.', 'ko');
  assert.equal(esPure1.text, '');
  assert.equal(esPure1.contaminated, true);

  const esPure2 = filterTranscriptForSource('O sea, si uno lo piensa, ¿no?', 'ko');
  assert.equal(esPure2.text, '');
  assert.equal(esPure2.contaminated, true);

  const esMixed = filterTranscriptForSource('que en términos de marketing, tenemos que entender 지금 A2G 내에서 요청이 온 게 있어요.', 'ko');
  assert.equal(esMixed.text, '');
  assert.equal(esMixed.contaminated, true);

  const itMixed = filterTranscriptForSource('Guarda, insomma, 해시 코드로 값을 기준으로 정해져 있는 게 워낙 많을 거니까 각자 담당하시는 그 해시 코드를 보고', 'ko');
  assert.equal(itMixed.contaminated, true);
  assert.equal(itMixed.text, '해시 코드로 값을 기준으로 정해져 있는 게 워낙 많을 거니까 각자 담당하시는 그 해시 코드를 보고');

  const itMixedHeavy = filterTranscriptForSource('Guarda, insomma, 해시 코드로 값을 기준으로', 'ko');
  assert.equal(itMixedHeavy.text, '');
  assert.equal(itMixedHeavy.contaminated, true);

  const trMixed = filterTranscriptForSource('Evet, bismillah. Eee geçen güncellemeleri bir hızlı ne derler? the engineering team 원래 기술 지도를', 'ko');
  assert.equal(trMixed.text, '');
  assert.equal(trMixed.contaminated, true);

  const trShort = filterTranscriptForSource('Evet, bismillah. the engineering team 원래 기술 지도를 정말 잘 만들어 주셨어요.', 'ko');
  assert.equal(trShort.contaminated, true);
  assert.equal(trShort.text, 'the engineering team 원래 기술 지도를 정말 잘 만들어 주셨어요.');

  const techMix = filterTranscriptForSource('DCP debug stack으로 export하고 Linear에 TODO 남겨둘게요.', 'ko');
  assert.equal(techMix.text, 'DCP debug stack으로 export하고 Linear에 TODO 남겨둘게요.');
  assert.equal(techMix.contaminated, false);

  const enwayWord = filterTranscriptForSource('enway', 'ko');
  assert.equal(enwayWord.text, 'enway');
  assert.equal(enwayWord.contaminated, false);
});

test('gemini-live-translate uses tiered source-locked setup and suppresses contaminated hallucinated turns', async () => {
  const sockets = [];
  class TieredSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      this.bufferedAmount = 0;
      this.sent = [];
      sockets.push(this);
      setImmediate(() => this.emit('open'));
    }
    send(payload) {
      const msg = JSON.parse(payload);
      this.sent.push(msg);
      if (msg.setup) {
        if (sockets.length === 1) {
          setImmediate(() => this.emit('message', Buffer.from(JSON.stringify({ error: { message: 'Unsupported realtimeInputConfig' } }))));
        } else {
          setImmediate(() => this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} }))));
        }
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; }
  }

  const events = [];
  let translatedCleanText = '';
  const fakeFetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    translatedCleanText = body.contents[0].parts[0].text;
    return fakeStream([{ candidates: [{ content: { parts: [{ text: 'Thank you on the quiet night.' }] }, finishReason: 'STOP' }] }]);
  };

  const session = new SpeechSession(
    { sttProvider: 'gemini-live-translate', source: 'ko', target: 'en', noiseMode: 'voice-focus', customVocabulary: 'Polyglot Live' },
    { gemini: 'gem-key' },
    e => events.push(e),
    { WebSocketImpl: TieredSocket, fetchImpl: fakeFetch, paragraphMerge: false },
  );

  try {
    const tier0 = session.buildGeminiLiveSetup(0);
    assert.deepEqual(tier0.setup.inputAudioTranscription.languageCodes, ['ko-KR']);
    assert.deepEqual(tier0.setup.inputAudioTranscription.customVocabulary, ['Polyglot Live']);
    assert.match(tier0.setup.systemInstruction.parts[0].text, /speaking Korean/i);
    assert.equal(tier0.setup.realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity, 'START_SENSITIVITY_LOW');

    await session.start(16000, 0);
    assert.equal(sockets.length, 2);
    assert.equal(session.liveSetupTier, 1);
    assert.deepEqual(sockets[1].sent[0].setup.inputAudioTranscription.languageCodes, ['ko-KR']);
    assert.match(sockets[1].sent[0].setup.systemInstruction.parts[0].text, /speaking Korean/i);
    assert.equal(sockets[1].sent[0].setup.realtimeInputConfig, undefined);

    // 1. Clean Korean turn commits with direct translation.
    session.consumeGeminiLive({
      serverContent: {
        inputTranscription: { text: '안녕하세요.' },
        outputTranscription: { text: 'Hello.' },
        turnComplete: true,
      },
    });
    const cleanCount = events.filter(e => e.type === 'segment' && e.segment.final).length;
    assert.equal(cleanCount, 1);

    // 2. Pure hallucinated Spanish turn must be dropped and NOT append English onto the previous Korean paragraph.
    session.consumeGeminiLive({
      serverContent: {
        inputTranscription: { text: 'Ay, yo ni me acuerdo yo,' },
        outputTranscription: { text: 'Oh, I do not even remember,' },
        turnComplete: true,
      },
    });
    assert.equal(events.filter(e => e.type === 'segment' && e.segment.final).length, 1);
    assert.ok(events.filter(e => e.type === 'translation').every(e => !/remember/i.test(e.text)));

    // 3. Mixed Korean+Devanagari turn strips Devanagari, discards contaminated outputTranscription, and re-translates cleanly via Gemini.
    session.consumeGeminiLive({
      serverContent: {
        inputTranscription: { text: 'I टपका उनने मन 기적 소리 끊어진 밤에 고맙습니다.' },
        outputTranscription: { text: 'I dripped them in my heart thank you.' },
        turnComplete: true,
      },
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    const finals = events.filter(e => e.type === 'segment' && e.segment.final);
    assert.equal(finals.length, 2);
    assert.doesNotMatch(finals[1].segment.text, /टपका|उनने|मन/);
    assert.match(finals[1].segment.text, /기적 소리/);
    assert.ok(translatedCleanText.includes('기적 소리'));
    assert.ok(events.filter(e => e.type === 'translation').every(e => !/dripped/i.test(e.text)));
  } finally {
    session.dispose();
  }
});

test('splitWavIntoChunks keeps short real fixture intact and cuts 7-minute WAV near quiet gaps', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const fixturePath = path.join(__dirname, 'fixtures', 'scrum-261223-farfield.wav');
  const realWav = fs.readFileSync(fixturePath);
  const single = splitWavIntoChunks(realWav, { targetChunkSec: 180 });
  assert.equal(single.length, 1);
  assert.equal(single[0].startSec, 0);
  assert.ok(single[0].durationSec > 9 && single[0].durationSec < 10);

  // Build synthetic 420s (7 min) 16 kHz mono WAV with loud sine speech and silence valleys around 175s & 355s.
  const sr = 16000;
  const totalSec = 420;
  const pcm = Buffer.alloc(sr * totalSec * 2);
  for (let i = 0; i < sr * totalSec; i++) {
    const t = i / sr;
    const inQuietGap = (t >= 174 && t <= 176) || (t >= 354 && t <= 356);
    const amp = inQuietGap ? 10 : 8000;
    pcm.writeInt16LE(Math.round(amp * Math.sin(2 * Math.PI * 440 * t)), i * 2);
  }
  const bigWav = encodeWav(pcm, sr, 1);
  const chunks = splitWavIntoChunks(bigWav, { targetChunkSec: 180, searchWindowSec: 12, minChunkSec: 15 });
  assert.ok(chunks.length >= 2, `expected >= 2 chunks, got ${chunks.length}`);
  assert.equal(chunks[0].startSec, 0);
  assert.ok(chunks[0].durationSec >= 174 && chunks[0].durationSec <= 176.2, `expected first cut near 175s silence gap, got ${chunks[0].durationSec}s`);
  for (const ch of chunks) {
    assert.equal(ch.bytes.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(ch.bytes.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(ch.bytes.readUInt32LE(40), ch.bytes.byteLength - 44);
  }
  const lastEnd = chunks.at(-1).startSec + chunks.at(-1).durationSec;
  assert.ok(Math.abs(lastEnd - totalSec) < 0.05);
});

test('parseOfflineTranscriptResponse handles fences, arrays, truncated JSON recovery, and offsets', () => {
  const fenced = '```json\n{"segments":[{"start":1.5,"end":4.0,"speaker":0,"language":"ko","text":"안녕하세요","translation":"Hello"}]}\n```';
  const parsed = parseOfflineTranscriptResponse(fenced, 'ko', 120);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].start, 121.5);
  assert.equal(parsed[0].end, 124);
  assert.equal(parsed[0].speaker, 0);
  assert.equal(parsed[0].text, '안녕하세요');

  const topArr = parseOfflineTranscriptResponse('[{"start":"01:05","end":"01:10","speaker":"Speaker 2","text":"네"}]', 'ko', 10);
  assert.equal(topArr[0].start, 75);
  assert.equal(topArr[0].end, 80);
  assert.equal(topArr[0].speaker, 1);

  const truncated = '{"segments":[{"start":0,"end":2,"speaker":0,"language":"ko","text":"첫번째","translation":"First"},{"start":2,"end":4,"speaker":1,"language":"ko","text":"두번째","translation":"Sec';
  const recovered = parseOfflineTranscriptResponse(truncated, 'ko', 0);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].text, '첫번째');
});

test('transcribeAudioOffline passes rolling context, shifts timestamps, falls back on 503, filters hallucinations, and emits progress', async () => {
  const chunkA = { bytes: encodeWav(Buffer.alloc(3200), 16000, 1), startSec: 0, durationSec: 0.1, mimeType: 'audio/wav' };
  const chunkB = { bytes: encodeWav(Buffer.alloc(3200), 16000, 1), startSec: 180, durationSec: 0.1, mimeType: 'audio/wav' };
  const calls = [];
  const progressEvents = [];

  const result = await transcribeAudioOffline({
    chunks: [chunkA, chunkB],
    source: 'ko',
    target: 'en',
    customVocabulary: 'Polyglot, Kubernetes',
    model: 'gemini-3.8-flash',
    fallbackModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
    key: 'gem-key',
    retryDelayMs: 5,
    onProgress: p => progressEvents.push(p),
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      const modelMatch = /models\/([^:]+):generateContent/.exec(String(url));
      const requestedModel = decodeURIComponent(modelMatch?.[1] || '');
      const userText = body.contents[0].parts[1].text;
      calls.push({ model: requestedModel, userText, system: body.systemInstruction.parts[0].text });

      if (calls.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'Overloaded' } }), { status: 503 });
      }
      if (userText.includes('part 1 of 2')) {
        return new Response(JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  segments: [
                    { start: 0, end: 5, speaker: 0, language: 'ko', text: '오늘 회의 시작합니다.', translation: 'Starting today meeting.' },
                    { start: 5, end: 7, speaker: 0, language: 'es', text: 'Ay, yo ni me acuerdo yo', translation: 'Oh I do not remember' },
                  ],
                }),
              }],
            },
          }],
        }));
      }
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                segments: [
                  { start: 1.2, end: 4.8, speaker: 1, language: 'ko', text: '네, Kubernetes 배포 확인했습니다.', translation: 'Yes, confirmed the Kubernetes deployment.' },
                ],
              }),
            }],
          },
        }],
      }));
    },
  });

  assert.equal(calls.length, 3);
  assert.equal(calls[0].model, 'gemini-3.8-flash');
  assert.equal(calls[1].model, 'gemini-3.5-flash-lite');
  assert.match(calls[0].system, /Kubernetes/);
  assert.match(calls[2].userText, /오늘 회의 시작합니다/);
  assert.equal(result.chunkCount, 2);
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0].start, 0);
  assert.equal(result.segments[1].start, 181.2);
  assert.equal(result.segments[1].end, 184.8);
  assert.equal(progressEvents.length, 4);
  assert.equal(progressEvents.at(-1).percent, 100);
});

test('parseOfflineTranscriptResponse repairs MMSS numeric drift, preserves valid seconds, and clamps to clip duration', () => {
  const drifted = JSON.stringify({
    segments: [
      { start: 0.98, end: 1.05, speaker: 0, language: 'en', text: 'Never mind.' },
      { start: 56.51, end: 58.9, speaker: 1, language: 'en', text: 'Reed!' },
      { start: 105.51, end: 125.75, speaker: 1, language: 'en', text: 'Multiverse line.' },
      { start: 157.08, end: 204.99, speaker: 2, language: 'en', text: 'Paul Rudd intro.' },
      { start: 236.0, end: 303.88, speaker: 3, language: 'en', text: 'Closing answer.' },
    ],
  });
  const fixed = parseOfflineTranscriptResponse(drifted, 'en', 0, 183.24);
  assert.equal(fixed[0].start, 0.98);
  assert.equal(fixed[1].start, 56.51);
  assert.equal(fixed[2].start, 65.51);
  assert.equal(fixed[2].end, 85.75);
  assert.equal(fixed[3].start, 117.08);
  assert.equal(fixed[3].end, 124.99);
  assert.equal(fixed[4].start, 156.0);
  assert.equal(fixed[4].end, 183.24);

  const validMmssStr = parseOfflineTranscriptResponse(
    JSON.stringify({ segments: [{ start: '01:05', end: '04:00', speaker: 0, language: 'en', text: 'Clamped.' }] }),
    'en',
    0,
    183.24,
  );
  assert.equal(validMmssStr[0].start, 65);
  assert.equal(validMmssStr[0].end, 183.24);

  const validSeconds = parseOfflineTranscriptResponse(
    JSON.stringify({ segments: [{ start: 65, end: 120, speaker: 0, language: 'en', text: 'Normal seconds.' }] }),
    'en',
    0,
    180,
  );
  assert.equal(validSeconds[0].start, 65);
  assert.equal(validSeconds[0].end, 120);
});

test('splitWavIntoChunks defaults to 75s chunks and transcribeAudioOffline runs 2-stage pipeline with blip filtering', async () => {
  const sr = 16000;
  const totalSec = 183;
  const pcm183 = Buffer.alloc(sr * totalSec * 2);
  const defaultChunks = splitWavIntoChunks(encodeWav(pcm183, sr, 1));
  assert.ok(defaultChunks.length >= 2, `expected >= 2 default 75s chunks for 183s WAV, got ${defaultChunks.length}`);

  const chunkA = { bytes: encodeWav(Buffer.alloc(3200), 16000, 1), startSec: 0, durationSec: 70, mimeType: 'audio/wav' };
  const calls = [];
  const progressEvents = [];

  const result = await transcribeAudioOffline({
    chunks: [chunkA],
    source: 'en',
    target: 'vi',
    model: 'gemini-3.8-flash',
    fallbackModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
    key: 'gem-key',
    retryDelayMs: 5,
    onProgress: p => progressEvents.push(p),
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push({ url: String(url), system: body.systemInstruction.parts[0].text, parts: body.contents[0].parts });
      if (calls.length === 1) {
        return new Response(JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  segments: [
                    { start: '00:01', end: '00:01.07', speaker: 0, language: 'en', text: 'Never mind.' },
                    { start: '00:02', end: '00:02.30', speaker: 0, language: 'en', text: 'Never mind.' },
                    { start: '00:10', end: '00:14', speaker: 0, language: 'en', text: 'Which MCU character has the best hair?' },
                    { start: '00:14.2', end: '00:14.8', speaker: 1, language: 'en', text: 'Thor.' },
                  ],
                }),
              }],
            },
          }],
        }));
      }
      const userJson = JSON.parse(body.contents[0].parts[0].text.split('\n').slice(1).join('\n'));
      assert.equal(userJson.segments.length, 2);
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                translations: [
                  { id: 'seg-off-1', translation: 'Nhân vật MCU nào có mái tóc đẹp nhất?' },
                  { id: 'seg-off-2', translation: 'Thor.' },
                ],
              }),
            }],
          },
        }],
      }));
    },
  });

  assert.equal(calls.length, 2);
  assert.match(calls[0].system, /NEVER combine two different speakers/i);
  assert.match(calls[0].system, /"MM:SS"/);
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0].text, 'Which MCU character has the best hair?');
  assert.equal(result.segments[0].translation, 'Nhân vật MCU nào có mái tóc đẹp nhất?');
  assert.equal(result.segments[1].speaker, 1);
  assert.equal(result.segments[1].text, 'Thor.');
  assert.equal(result.segments[1].translation, 'Thor.');
  assert.ok(progressEvents.some(p => p.stage === 'transcribing'));
  assert.ok(progressEvents.some(p => p.stage === 'translating'));
  assert.equal(progressEvents.at(-1).percent, 100);

  // Same-language source === target skips Stage 2 translation call.
  let sameLangCalls = 0;
  const sameRes = await transcribeAudioOffline({
    chunks: [chunkA],
    source: 'en',
    target: 'en',
    key: 'gem-key',
    fetchImpl: async () => {
      sameLangCalls++;
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                segments: [{ start: '00:05', end: '00:08', speaker: 0, language: 'en', text: 'Hello everyone.' }],
              }),
            }],
          },
        }],
      }));
    },
  });
  assert.equal(sameLangCalls, 1);
  assert.equal(sameRes.segments[0].translation, 'Hello everyone.');
});

test('summarizeConversation immediately falls back on TimeoutError and formats exhausted timeouts cleanly', async () => {
  const attempted = [];
  const res = await summarizeConversation({
    segments: [{ id: 's1', text: 'Hello world', translation: 'Xin chào thế giới', speaker: 0, language: 'en', start: 0, end: 5 }],
    source: 'en',
    target: 'vi',
    level: 'standard',
    model: 'gemini-3.8-flash',
    fallbackModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
    key: 'gem-key',
    retryDelayMs: 5,
    fetchImpl: async url => {
      const m = /models\/([^:]+):generateContent/.exec(String(url));
      const modelName = decodeURIComponent(m?.[1] || '');
      attempted.push(modelName);
      if (attempted.length === 1) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                title: 'Fallback Summary',
                overview: 'Recovered via faster fallback model.',
                sections: [],
                keyPoints: ['Switched immediately'],
                actionItems: [],
                openQuestions: [],
              }),
            }],
          },
        }],
      }));
    },
  });

  assert.deepEqual(attempted, ['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  assert.equal(res.title, 'Fallback Summary');
  assert.equal(res.status, 'ready');

  await assert.rejects(
    () => summarizeConversation({
      segments: [{ id: 's1', text: 'Hello', translation: 'Xin chào', speaker: 0, language: 'en', start: 0, end: 2 }],
      source: 'en',
      target: 'vi',
      model: 'gemini-3.8-flash',
      fallbackModels: ['gemini-3.5-flash-lite'],
      key: 'gem-key',
      retryDelayMs: 5,
      fetchImpl: async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    }),
    /took too long/i,
  );
});

test('splitWavIntoChunks supports overlapSec while keeping default non-overlapping chunks', () => {
  const sr = 16000;
  const totalSec = 140;
  const pcm = Buffer.alloc(sr * totalSec * 2);
  for (let i = 0; i < sr * totalSec; i++) {
    const t = i / sr;
    const amp = (t >= 58 && t <= 62) ? 10 : 6000;
    pcm.writeInt16LE(Math.round(amp * Math.sin(2 * Math.PI * 300 * t)), i * 2);
  }
  const wav = encodeWav(pcm, sr, 1);

  const noOverlap = splitWavIntoChunks(wav, { targetChunkSec: 60 });
  assert.ok(noOverlap.length >= 2);
  assert.equal(noOverlap[1].overlapLeadSec, undefined);

  const overlapped = splitWavIntoChunks(wav, { targetChunkSec: 60, overlapSec: 4, searchWindowSec: 8, minChunkSec: 12 });
  assert.ok(overlapped.length >= 2);
  assert.ok(overlapped[1].overlapLeadSec >= 3.5 && overlapped[1].overlapLeadSec <= 4.1);
  assert.ok(Math.abs(overlapped[1].seamSec - (overlapped[1].startSec + overlapped[1].overlapLeadSec)) < 0.05);
  const lastEnd = overlapped.at(-1).startSec + overlapped.at(-1).durationSec;
  assert.ok(Math.abs(lastEnd - totalSec) < 0.05);
});

test('transcribeAudioOffline allows genuine English code-switching in ko mode, dedupes seam overlaps, and retries sparse speech-active chunks', async () => {
  const sr = 16000;
  const pcm40 = Buffer.alloc(sr * 40 * 2);
  for (let i = 0; i < sr * 40; i++) {
    const t = i / sr;
    // Alternating speech bursts and pauses so activeRatio >= 0.25 and maxRms >= 0.015
    const amp = Math.floor(t) % 2 === 0 ? 5000 : 100;
    pcm40.writeInt16LE(Math.round(amp * Math.sin(2 * Math.PI * 440 * t)), i * 2);
  }
  const wav40 = encodeWav(pcm40, sr, 1);
  const activity = measureWavSpeechActiveRatio(wav40);
  assert.ok(activity.activeRatio >= 0.25 && activity.maxRms >= 0.015);

  const seamDeduped = dedupeOverlappingOfflineSegments(
    [{ id: 's1', start: 51, end: 55.2, speaker: 0, language: 'ko', text: 'S3 카탈로그 전환 관련해서 모니터링하고' }],
    [
      { id: 's2', start: 51.2, end: 57, speaker: 0, language: 'ko', text: 'S3 카탈로그 전환 관련해서 모니터링하고 있습니다.' },
      { id: 's3', start: 58, end: 62, speaker: 1, language: 'en', text: 'Yes, that looks good.' },
    ],
    55,
    4,
  );
  assert.equal(seamDeduped.length, 1);
  assert.equal(seamDeduped[0].text, 'Yes, that looks good.');

  const calls = [];
  const res = await transcribeAudioOffline({
    chunks: [{ bytes: wav40, startSec: 0, durationSec: 40, mimeType: 'audio/wav' }],
    source: 'ko',
    target: 'ko',
    model: 'gemini-3.8-flash',
    fallbackModels: ['gemini-3.8-flash'],
    key: 'gem-key',
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body.systemInstruction.parts[0].text);
      if (calls.length === 1) {
        // First full-chunk pass returns suspiciously sparse output (< 28 chars for 40s).
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [{ start: '00:02', end: '00:04', speaker: 0, language: 'ko', text: '네' }] }) }] } }],
        }));
      }
      if (calls.length === 2) {
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [{ start: '00:02', end: '00:18', speaker: 0, language: 'ko', text: '오늘 공유할 S3 전환 관련 내용입니다.' }] }) }] } }],
        }));
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [{ start: '00:04', end: '00:16', speaker: 1, language: 'ko', text: 'We keep withdraw flag in database.' }] }) }] } }],
      }));
    },
  });

  assert.equal(calls.length, 3, 'expected sparse 40s speech-active chunk to retry as 2 overlapping sub-chunks');
  assert.match(calls[0], /genuinely switch into English/i);
  assert.equal(res.segments.length, 2);
  assert.equal(res.segments[0].text, '오늘 공유할 S3 전환 관련 내용입니다.');
  assert.equal(res.segments[1].text, 'We keep withdraw flag in database.');
});

test('commitClause emits segment-remove when buffering a short fragment that had an interim row', () => {
  const events = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live', source: 'ko', target: 'en', model: 'gemini-3.5-flash-lite', liveInterval: 0 },
    { gemini: 'gem-key' },
    e => events.push(e),
    { paragraphMerge: true, orphanFlushMs: 5000, paragraphGapMs: 5000 },
  );
  speech.queue.dispose();
  speech.queue = { submit() {}, cancel() {}, dispose() {} };
  try {
    const id = speech.pendingId;
    speech.pending = { id, text: '무자비', start: 93, end: 93.5, final: false };
    assert.equal(speech.commitClause('무자비', 93, 93.5, { clauseId: id }), null);
    assert.ok(events.some(e => e.type === 'segment-remove' && e.id === id), 'expected segment-remove for buffered interim orphan');
  } finally {
    speech.dispose();
  }
});

test('ModelHealthTracker.orderModels deprioritizes timed-out models and shares cooldown across offline and summary', async () => {
  const tracker = new ModelHealthTracker({ cooldownMs: 45000, timeoutCooldownMs: 300000 });
  const t0 = 100000;
  tracker.markFailure('gemini-3.8-flash', Object.assign(new Error('timeout'), { name: 'TimeoutError' }), t0);
  tracker.markFailure('gemini-4-hydrogen', { status: 404, modelUnavailable: true }, t0);
  assert.deepEqual(
    tracker.orderModels(['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'], t0 + 60000),
    ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-hydrogen'],
  );

  // Offline Stage 1 times out on gemini-3.8-flash -> succeeds on gemini-3.5-flash-lite.
  // Stage 2 batch misses seg-off-1 -> per-segment fallback MUST use gemini-3.5-flash-lite (NOT gemini-3.8-flash).
  // Subsequent summarizeConversation sharing modelHealth MUST start immediately on gemini-3.5-flash-lite.
  const sharedHealth = new ModelHealthTracker({ cooldownMs: 45000, timeoutCooldownMs: 300000 });
  const callLog = [];
  const chunkA = { bytes: encodeWav(Buffer.alloc(3200), 16000, 1), startSec: 0, durationSec: 10, mimeType: 'audio/wav' };
  const offlineRes = await transcribeAudioOffline({
    chunks: [chunkA],
    source: 'ko',
    target: 'en',
    model: 'gemini-3.8-flash',
    fallbackModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'],
    modelHealth: sharedHealth,
    key: 'gem-key',
    retryDelayMs: 5,
    fetchImpl: async (url, opts) => {
      const m = /models\/([^:]+):(?:streamGenerateContent|generateContent)/.exec(String(url));
      const modelName = decodeURIComponent(m?.[1] || '');
      const isStream = String(url).includes(':streamGenerateContent');
      const body = JSON.parse(opts.body);
      const isStage1 = Boolean(body.contents?.[0]?.parts?.some(p => p.inlineData));
      callLog.push({ stage: isStream ? 'seg-fallback' : (isStage1 ? 'stage1' : 'stage2-batch'), model: modelName });
      if (isStage1 && modelName === 'gemini-3.8-flash') {
        throw new DOMException('timeout', 'TimeoutError');
      }
      if (isStage1) {
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [
            { start: '00:01', end: '00:04', speaker: 0, language: 'ko', text: '안녕하세요.' },
            { start: '00:05', end: '00:08', speaker: 1, language: 'ko', text: '반갑습니다.' },
          ] }) }] } }],
        }));
      }
      if (isStream) {
        return fakeStream([{ candidates: [{ content: { parts: [{ text: 'Hello.' }] }, finishReason: 'STOP' }] }]);
      }
      // Return only seg-off-2 so seg-off-1 triggers per-segment fallback.
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ translations: [
          { id: 'seg-off-2', translation: 'Nice to meet you.' },
        ] }) }] } }],
      }));
    },
  });

  assert.equal(offlineRes.modelUsed, 'gemini-3.5-flash-lite');
  assert.equal(offlineRes.segments[0].translation, 'Hello.');
  assert.equal(offlineRes.segments[1].translation, 'Nice to meet you.');
  assert.deepEqual(callLog, [
    { stage: 'stage1', model: 'gemini-3.8-flash' },
    { stage: 'stage1', model: 'gemini-3.5-flash-lite' },
    { stage: 'stage2-batch', model: 'gemini-3.5-flash-lite' },
    { stage: 'seg-fallback', model: 'gemini-3.5-flash-lite' },
  ]);

  const sumModels = [];
  const sumRes = await summarizeConversation({
    segments: offlineRes.segments,
    source: 'ko',
    target: 'en',
    level: 'standard',
    model: 'gemini-3.8-flash',
    fallbackModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
    modelHealth: sharedHealth,
    key: 'gem-key',
    fetchImpl: async url => {
      const m = /models\/([^:]+):generateContent/.exec(String(url));
      sumModels.push(decodeURIComponent(m?.[1] || ''));
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ title: 'Greeting', overview: 'Said hello.', sections: [], keyPoints: ['Hi'], actionItems: [], openQuestions: [] }) }] } }],
      }));
    },
  });
  assert.equal(sumRes.status, 'ready');
  assert.deepEqual(sumModels, ['gemini-3.5-flash-lite']);
});

test('isTwoWayPair, filterTranscriptForPair, and resolveTwoWayRouting handle bilingual pairs accurately', () => {
  assert.equal(isTwoWayPair('en', 'ko', true), true);
  assert.equal(isTwoWayPair('en', 'ko', false), false);
  assert.equal(isTwoWayPair('auto', 'ko', true), false);
  assert.equal(isTwoWayPair('ko', 'ko', true), false);

  // Pair filter keeps both EN and KO while dropping unrelated 3rd-language drift.
  assert.equal(filterTranscriptForPair('Let us review the API today.', 'en', 'ko').text, 'Let us review the API today.');
  assert.equal(filterTranscriptForPair('이번 sprint 배포는 API 체크 후 진행해요.', 'en', 'ko').text, '이번 sprint 배포는 API 체크 후 진행해요.');
  const drifted = filterTranscriptForPair('안녕하세요 привет 감사합니다', 'en', 'ko');
  assert.equal(drifted.contaminated, true);
  assert.equal(drifted.text, '안녕하세요 감사합니다');

  // Cross-script routing preserves tech loanwords in Korean.
  assert.deepEqual(resolveTwoWayRouting('이번 sprint 배포는 API 체크 후 진행해요.', 'en', 'ko'), { language: 'ko', target: 'en', ambiguous: false });
  assert.deepEqual(resolveTwoWayRouting('Let us check the deployment status today.', 'en', 'ko'), { language: 'en', target: 'ko', ambiguous: false });
  assert.deepEqual(resolveTwoWayRouting('네', 'en', 'ko'), { language: 'ko', target: 'en', ambiguous: false });

  // Same-script routing (en <-> vi, ja <-> zh).
  assert.deepEqual(resolveTwoWayRouting('Tôi đang kiểm tra hệ thống hôm nay.', 'en', 'vi'), { language: 'vi', target: 'en', ambiguous: false });
  assert.deepEqual(resolveTwoWayRouting('We should check the system today.', 'en', 'vi'), { language: 'en', target: 'vi', ambiguous: false });
  assert.deepEqual(resolveTwoWayRouting('今日はいい天気ですね。', 'zh', 'ja'), { language: 'ja', target: 'zh', ambiguous: false });
  assert.deepEqual(resolveTwoWayRouting('今天天气很好', 'zh', 'ja'), { language: 'zh', target: 'ja', ambiguous: false });

  // Hint fallback & ambiguous fallback.
  assert.deepEqual(resolveTwoWayRouting('12345', 'en', 'ko', 'ko'), { language: 'ko', target: 'en', ambiguous: false });
  assert.deepEqual(resolveTwoWayRouting('12345', 'en', 'ko'), { language: 'en', target: 'ko', ambiguous: true });
});

test('SpeechSession two-way mode configures Gemini Live Tier 0/1, routes alternating EN/KO turns, downgrades live-translate, and configures Soniox two_way', async () => {
  const sentSetups = [];
  let rejectFirstSetup = true;
  class TwoWaySocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; queueMicrotask(() => this.emit('open')); }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.setup) {
        sentSetups.push(msg.setup);
        if (rejectFirstSetup) {
          rejectFirstSetup = false;
          queueMicrotask(() => this.emit('message', JSON.stringify({ error: { message: 'multi languageCodes unsupported' } })));
        } else {
          queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
        }
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  const events = [];
  const translatedCalls = [];
  const speech = new SpeechSession(
    { sttProvider: 'gemini-live-translate', source: 'en', target: 'ko', twoWay: true, liveInterval: 0, refineContext: false },
    { gemini: 'gem-key' },
    e => events.push(e),
    {
      WebSocketImpl: TwoWaySocket,
      paragraphGapMs: 5000,
      fetchImpl: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        const prompt = body.systemInstruction.parts[0].text;
        const speechText = JSON.parse(body.contents[0].parts[0].text).currentSpeech;
        translatedCalls.push({ prompt, speechText });
        const reply = /Korean/.test(prompt.split('translate into')[1] || '') ? '좋아요, 시작합시다.' : 'Okay, let us start.';
        return fakeStream([{ candidates: [{ content: { parts: [{ text: reply }] }, finishReason: 'STOP' }] }]);
      },
    },
  );

  try {
    // gemini-live-translate automatically routes through source-aware gemini-live in two-way mode.
    assert.equal(speech.provider(), 'gemini-live');
    await speech.start(16000, 0);
    assert.equal(sentSetups.length, 2);
    assert.deepEqual(sentSetups[0].inputAudioTranscription.languageCodes, ['en-US', 'ko-KR']);
    assert.equal(sentSetups[0].inputAudioTranscription.mode, 'VERBATIM');
    assert.equal(sentSetups[1].inputAudioTranscription.languageCodes, undefined);
    assert.equal(sentSetups[1].inputAudioTranscription.mode, 'VERBATIM');

    speech.socket.emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: 'Okay, let us start the meeting now.', finished: true } } }));
    await new Promise(r => setTimeout(r, 40));
    speech.socket.emit('message', JSON.stringify({ serverContent: { inputTranscription: { text: '네, 지금 회의를 시작하겠습니다.', finished: true } } }));
    await new Promise(r => setTimeout(r, 60));

    const finals = events.filter(e => e.type === 'segment' && e.segment.final);
    const uniqueIds = [...new Set(finals.map(e => e.segment.id))];
    assert.equal(uniqueIds.length, 2);
    const seg1 = finals.filter(e => e.segment.id === uniqueIds[0]).at(-1).segment;
    const seg2 = finals.filter(e => e.segment.id === uniqueIds[1]).at(-1).segment;
    assert.equal(seg1.language, 'en');
    assert.equal(seg1.target, 'ko');
    assert.equal(seg2.language, 'ko');
    assert.equal(seg2.target, 'en');
    assert.equal(translatedCalls.length, 2);

    // Turning off two-way reconnects back to gemini-live-translate.
    await speech.setTwoWay(false);
    assert.equal(speech.isTwoWay(), false);
    assert.equal(speech.provider(), 'gemini-live-translate');
    assert.ok(sentSetups.length >= 3);
  } finally {
    speech.dispose();
  }

  // Soniox configures type: 'two_way' with language_a and language_b.
  let sonioxConfig = null;
  class SonioxMock extends EventEmitter {
    constructor() { super(); this.readyState = 1; queueMicrotask(() => this.emit('open')); }
    send(raw) { if (typeof raw === 'string' && raw.startsWith('{')) sonioxConfig = JSON.parse(raw); }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }
  const sx = new SpeechSession(
    { sttProvider: 'soniox', source: 'en', target: 'ko', twoWay: true },
    { soniox: 'sx-key' },
    () => {},
    { WebSocketImpl: SonioxMock },
  );
  try {
    await sx.start(16000, 0);
    assert.deepEqual(sonioxConfig.translation, { type: 'two_way', language_a: 'en', language_b: 'ko' });
    assert.deepEqual(sonioxConfig.language_hints, ['en', 'ko']);
  } finally {
    sx.dispose();
  }
});

test('transcribeAudioOffline two-way mode routes EN and KO segments bidirectionally and skips self-copy', async () => {
  let stage1Prompt = '';
  let stage2Payload = null;
  const res = await transcribeAudioOffline({
    audioBytes: encodeWav(makeSpeechPcm(1000)),
    source: 'en',
    target: 'ko',
    twoWay: true,
    key: 'gem-key',
    fetchImpl: async (url, opts) => {
      const body = JSON.parse(opts.body);
      const isStage1 = Boolean(body.contents?.[0]?.parts?.some(p => p.inlineData));
      const isStream = String(url).includes(':streamGenerateContent');
      if (isStage1) {
        stage1Prompt = body.systemInstruction.parts[0].text;
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [
            { start: '00:00', end: '00:02', speaker: 0, language: 'en', text: 'Can we ship today?' },
            { start: '00:03', end: '00:05', speaker: 1, language: 'ko', text: '네, 오늘 배포할 수 있습니다.' },
          ] }) }] } }],
        }));
      }
      if (isStream) {
        return fakeStream([{ candidates: [{ content: { parts: [{ text: '오늘 배포할 수 있을까요?' }] }, finishReason: 'STOP' }] }]);
      }
      stage2Payload = JSON.parse(body.contents[0].parts[0].text.replace(/^.*:\n/, ''));
      // Omit seg-off-1 so fallback runs with twoWay flags.
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ translations: [
          { id: 'seg-off-2', translation: 'Yes, we can ship today.' },
        ] }) }] } }],
      }));
    },
  });

  assert.match(stage1Prompt, /two-way bilingual conversation/);
  assert.equal(stage2Payload.segments[0].targetLanguage, 'Korean');
  assert.equal(stage2Payload.segments[1].targetLanguage, 'English');
  assert.equal(res.segments[0].language, 'en');
  assert.equal(res.segments[0].target, 'ko');
  assert.equal(res.segments[0].translation, '오늘 배포할 수 있을까요?');
  assert.equal(res.segments[1].language, 'ko');
  assert.equal(res.segments[1].target, 'en');
  assert.equal(res.segments[1].translation, 'Yes, we can ship today.');
  assert.equal('_twoWayAmbiguous' in res.segments[0], false);
});
