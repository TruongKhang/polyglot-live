'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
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
  computeHallucinationF1,
  computeWeightedScore,
  compareAgainstBaseline,
  validateBaselineRatchet,
  formatConsoleTable,
  formatMarkdownReport,
} = require('../eval/scoring.cjs');
const { HALLUCINATION_CASES, HOLDOUT_HYGIENE_CASES, BLIP_CASES, TIMESTAMP_CASES, discoverLiveTracks } = require('../eval/cases.cjs');
const { TRACK_REFERENCES } = require('../eval/references.cjs');
const {
  evaluateLiveStreamTrack,
  evaluateOfflineTrack,
  evaluateTranslationQuality,
  evaluateIsolatedTranslation,
  evaluateSummaryQuality,
  evaluateLiveTrack,
} = require('../eval/live-eval.cjs');
const { ModelHealthTracker } = require('../src/core.cjs');

const ROOT_DIR = path.resolve(__dirname, '..');

test('eval scoring computes continuous metrics, CER, chrF, turn F1, timestamp MAE, and prefix churn', () => {
  assert.equal(computeCer('안녕하세요!', '안녕하세요'), 0);
  assert.equal(scoreCer(0), 100);
  assert.equal(scoreLinear(15, 5, 25), 50);
  assert.equal(scoreLinear(30, 5, 25), 100);
  assert.equal(scoreLinear(1, 5, 25), 0);
  assert.equal(scoreLinear(1200, 6000, 1200), 100);
  assert.equal(scoreLinear(3600, 6000, 1200), 50);

  assert.equal(computeCharNgramF1('hello world', 'hello world', 4), 100);
  const partialF1 = computeCharNgramF1('hello there friend', 'hello world friend', 4);
  assert.ok(partialF1 > 30 && partialF1 < 95);

  assert.equal(computeTermRecall('An illegally parked car covered its license plate.', ['illegal', 'license plate', 'camera']), 66.67);
  assert.equal(countPrefixChurn('I went to the store today', 'I went to the market today'), 0);
  assert.equal(countPrefixChurn('I really liked that movie today', 'I actually hated that movie today'), 1);

  const diar = computeDiarizationTurnF1(
    [
      { speaker: 0, start: 1.5, end: 4.0 },
      { speaker: 1, start: 4.6, end: 7.0 },
      { speaker: 2, start: 7.8, end: 10.0 },
    ],
    [
      { speaker: 'A', start: 1.5, end: 4.0 },
      { speaker: 'B', start: 4.6, end: 7.1 },
      { speaker: 'C', start: 7.7, end: 10.2 },
    ],
  );
  assert.equal(diar.score, 100);
  assert.equal(diar.turnF1, 100);

  const tsGood = computeTimestampMae(
    [{ start: 1.6, end: 3.9 }, { start: 4.6, end: 7.0 }],
    [{ start: 1.5, end: 4.0 }, { start: 4.6, end: 7.1 }],
    10.2,
  );
  assert.equal(tsGood.boundsOk, true);
  assert.ok(tsGood.score > 90);

  const tsOver = computeTimestampMae([{ start: 0, end: 303 }], [{ start: 0, end: 183 }], 183.24);
  assert.equal(tsOver.boundsOk, false);
  assert.ok(tsOver.score < 30);

  const cleanKo = computeForeignContaminationRate('네, 오늘 스크럼 회의를 시작하겠습니다.', 'ko');
  assert.equal(cleanKo.cleanScore, 100);
  const dirtyKo = computeForeignContaminationRate('藤原君 que tenemos nosotros 오늘 회의', 'ko');
  assert.ok(dirtyKo.rate > 0.2 && dirtyKo.markers.includes('que tenemos'));
  assert.equal(computeHallucinationF1([{ expectedDrop: true, actualDrop: true }, { expectedDrop: true, actualDrop: false }]).recall, 0.5);
  assert.equal(computeWeightedScore([{ weight: 0.5, score: 100 }, { weight: 0.5, score: 80 }]), 90);
});

test('compareAgainstBaseline schema v2 enforces CI Gate pass AND capability floors/maxDrop', () => {
  const baseline = {
    schemaVersion: 2,
    capability: {
      overallScore: 80,
      overallMinScore: 75,
      overallMaxDrop: 2.0,
      dimensions: {
        acoustic_headroom: { score: 82, minScore: 77, maxDrop: 2.5 },
        unseen_hygiene_holdout: { score: 78, minScore: 73, maxDrop: 2.5 },
      },
    },
  };
  const ok = compareAgainstBaseline({
    ciGate: { passed: true, checks: [{ id: 'a', name: 'A', passed: true }] },
    capability: {
      overallScore: 80,
      dimensions: [
        { id: 'acoustic_headroom', name: 'Acoustic', score: 82, weight: 0.5 },
        { id: 'unseen_hygiene_holdout', name: 'Holdout', score: 78, weight: 0.5 },
      ],
    },
  }, baseline);
  assert.equal(ok.passed, true);
  assert.equal(ok.dimensions.acoustic_headroom.headroom, 18);

  const gateFail = compareAgainstBaseline({
    ciGate: { passed: false, checks: [{ id: 'x', name: 'DSP Gate', passed: false }] },
    capability: {
      overallScore: 85,
      dimensions: [
        { id: 'acoustic_headroom', name: 'Acoustic', score: 85, weight: 0.5 },
        { id: 'unseen_hygiene_holdout', name: 'Holdout', score: 85, weight: 0.5 },
      ],
    },
  }, baseline);
  assert.equal(gateFail.passed, false);
  assert.ok(gateFail.regressions.some(r => r.id === 'ciGate'));

  const capDrop = compareAgainstBaseline({
    ciGate: { passed: true, checks: [] },
    capability: {
      overallScore: 77,
      dimensions: [
        { id: 'acoustic_headroom', name: 'Acoustic', score: 79, weight: 0.5 },
        { id: 'unseen_hygiene_holdout', name: 'Holdout', score: 75, weight: 0.5 },
      ],
    },
  }, baseline);
  assert.equal(capDrop.passed, false);
  assert.ok(capDrop.regressions.some(r => r.id === 'unseen_hygiene_holdout'));
  assert.ok(capDrop.regressions.some(r => r.id === 'overall'));
});

test('cases include 28 regression + 24 unseen holdout cases and gold TRACK_REFERENCES', () => {
  assert.equal(HALLUCINATION_CASES.length, 28);
  assert.equal(HOLDOUT_HYGIENE_CASES.length, 24);
  assert.equal(BLIP_CASES.length, 2);
  assert.equal(TIMESTAMP_CASES.length, 4);
  assert.ok(Object.keys(TRACK_REFERENCES).length >= 9);

  const tracks = discoverLiveTracks(ROOT_DIR);
  const ms = tracks.find(t => t.id === 'scrum-261223-multispeaker');
  assert.ok(ms);
  assert.equal(ms.expectedSpeakers, 3);
  assert.equal(ms.turns.length, 3);
  assert.ok(ms.referenceTranslation.length > 10);
  assert.ok(ms.keyFacts.length >= 2);
});

test('live-eval evaluators score live streaming, offline 2-stage, translation judge, and 3-level summary fact recall', async () => {
  const track = discoverLiveTracks(ROOT_DIR).find(t => t.id === 'scrum-261223-multispeaker');

  // 1. Mock WebSocket for evaluateLiveStreamTrack
  class MockLiveSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; queueMicrotask(() => this.emit('open')); }
    send(raw) {
      if (typeof raw !== 'string') return;
      const msg = JSON.parse(raw);
      if (msg.setup) queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
      if (msg.realtimeInput?.audioStreamEnd) {
        queueMicrotask(() => this.emit('message', JSON.stringify({
          serverContent: { inputTranscription: { text: '예시가 적혀져 있어 가지고', finished: true } },
        })));
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  const streamRes = await evaluateLiveStreamTrack({
    track,
    key: 'mock-key',
    target: 'en',
    pace: Infinity,
    waitAfterStopMs: 80,
    WebSocketImpl: MockLiveSocket,
    fetchImpl: async () => new Response('data: {"candidates":[{"content":{"parts":[{"text":"Because an example is written down."}]},"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  });
  assert.equal(streamRes.skipped, false);
  assert.ok(streamRes.streamScore > 40);

  // 2. Mock offline + translation judge + 3-level summary fact judge
  const offlineRes = await evaluateOfflineTrack({
    track,
    key: 'mock-key',
    target: 'en',
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const isStage1 = Boolean(body.contents[0].parts.some(p => p.inlineData));
      const payload = isStage1
        ? { segments: [
          { start: '00:01.6', end: '00:03.9', speaker: 0, language: 'ko', text: '예시가 적혀져 있어 가지고' },
          { start: '00:04.7', end: '00:07.0', speaker: 1, language: 'ko', text: '지금 프로젝트를 진행하면서' },
          { start: '00:07.8', end: '00:10.0', speaker: 2, language: 'ko', text: '어 저는 솔직히 말씀드리면' },
        ] }
        : { translations: [
          { id: 'seg-off-1', translation: 'Because an example is written down.' },
          { id: 'seg-off-2', translation: 'While working on the current project.' },
          { id: 'seg-off-3', translation: 'Um, to be honest with you.' },
        ] };
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }));
    },
  });
  assert.equal(offlineRes.cer, 0);
  assert.equal(offlineRes.diarizationScore, 100);

  const transRes = await evaluateTranslationQuality({
    segments: offlineRes.segments,
    track,
    source: 'ko',
    target: 'en',
    key: 'mock-key',
    useJudge: true,
    fetchImpl: async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ adequacy: 9, fluency: 8, terminology: 9, noHallucination: 10, note: 'accurate' }) }] } }],
    })),
  });
  assert.ok(transRes.score > 85 && transRes.judgeScore === 90);

  const sumRes = await evaluateSummaryQuality({
    segments: offlineRes.segments,
    track,
    source: 'ko',
    target: 'en',
    key: 'mock-key',
    useJudge: true,
    fetchImpl: async (_url, opts) => {
      const sys = JSON.parse(opts.body).systemInstruction.parts[0].text;
      if (/fact-checker/i.test(sys)) {
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ briefFactsHit: 2, standardFactsHit: 3, detailedFactsHit: 3, hallucinatedClaims: 0, note: 'grounded' }) }] } }],
        }));
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ title: 'Scrum', overview: 'Detailed scrum overview text.', sections: [], keyPoints: ['Fact 1'], actionItems: [], openQuestions: [] }) }] } }],
      }));
    },
  });
  assert.equal(sumRes.summaryStatus, 'ready');
  assert.equal(sumRes.factRecallScore, 100);
  assert.equal(sumRes.groundingScore, 100);

  const combined = await evaluateLiveTrack({
    track,
    key: 'mock-key',
    target: 'en',
    liveMode: 'offline',
    useJudge: false,
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.contents[0].parts.some(p => p.inlineData)) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [{ start: '00:01.6', end: '00:03.9', speaker: 0, language: 'ko', text: '예시가 적혀져 있어 가지고' }] }) }] } }] }));
      }
      if (/interpreter/i.test(body.systemInstruction.parts[0].text)) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ translations: [{ id: 'seg-off-1', translation: 'Because an example is written down.' }] }) }] } }] }));
      }
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ title: 'S', overview: 'Example written down on project.', sections: [], keyPoints: ['example'], actionItems: [], openQuestions: [] }) }] } }] }));
    },
  });
  assert.ok(combined.trackScore > 0 && combined.trackScore <= 100);
});

test('compareAgainstBaseline strict mode rejects any score drop or missing baseline dimension', () => {
  const baseline = {
    schemaVersion: 2,
    capability: {
      overallScore: 58.22,
      overallMinScore: 53.22,
      overallMaxDrop: 2.0,
      dimensions: {
        acoustic_headroom: { name: 'Acoustic', score: 81.32, minScore: 76.32, maxDrop: 2.5 },
        unseen_hygiene_holdout: { name: 'Holdout', score: 35.12, minScore: 30.12, maxDrop: 2.5 },
      },
    },
  };

  const tie = compareAgainstBaseline({
    ciGate: { passed: true, checks: [] },
    capability: {
      overallScore: 58.22,
      dimensions: [
        { id: 'acoustic_headroom', name: 'Acoustic', score: 81.32, weight: 0.5 },
        { id: 'unseen_hygiene_holdout', name: 'Holdout', score: 35.12, weight: 0.5 },
      ],
    },
  }, baseline, { strict: true });
  assert.equal(tie.passed, true);
  assert.equal(tie.strict, true);
  assert.equal(tie.overallMaxDrop, 0);
  assert.equal(tie.dimensions.acoustic_headroom.maxDrop, 0);

  const improved = compareAgainstBaseline({
    ciGate: { passed: true, checks: [] },
    capability: {
      overallScore: 59.0,
      dimensions: [
        { id: 'acoustic_headroom', name: 'Acoustic', score: 82.0, weight: 0.5 },
        { id: 'unseen_hygiene_holdout', name: 'Holdout', score: 36.0, weight: 0.5 },
      ],
    },
  }, baseline, { strict: true });
  assert.equal(improved.passed, true);

  // Even a -0.01 drop on one dimension fails under strict mode even when overall improves.
  const tinyDrop = compareAgainstBaseline({
    ciGate: { passed: true, checks: [] },
    capability: {
      overallScore: 60.0,
      dimensions: [
        { id: 'acoustic_headroom', name: 'Acoustic', score: 84.89, weight: 0.5 },
        { id: 'unseen_hygiene_holdout', name: 'Holdout', score: 35.11, weight: 0.5 },
      ],
    },
  }, baseline, { strict: true });
  assert.equal(tinyDrop.passed, false);
  assert.ok(tinyDrop.regressions.some(r => r.id === 'unseen_hygiene_holdout' && /strict no-regression/.test(r.reasons[0])));

  const missingDim = compareAgainstBaseline({
    ciGate: { passed: true, checks: [] },
    capability: {
      overallScore: 81.32,
      dimensions: [
        { id: 'acoustic_headroom', name: 'Acoustic', score: 81.32, weight: 1.0 },
      ],
    },
  }, baseline, { strict: true });
  assert.equal(missingDim.passed, false);
  assert.ok(missingDim.regressions.some(r => r.id === 'unseen_hygiene_holdout' && /missing baseline dimension/.test(r.reasons[0])));
});

test('validateBaselineRatchet allows unchanged/upward baselines and rejects tampering', () => {
  const base = {
    schemaVersion: 2,
    capability: {
      overallScore: 58.22,
      overallMinScore: 58.22,
      overallMaxDrop: 0,
      dimensions: {
        acoustic_headroom: { score: 81.32, minScore: 81.32, maxDrop: 0 },
        unseen_hygiene_holdout: { score: 35.12, minScore: 35.12, maxDrop: 0 },
      },
    },
  };
  const reportSame = {
    capability: {
      overallScore: 58.22,
      dimensions: [
        { id: 'acoustic_headroom', score: 81.32 },
        { id: 'unseen_hygiene_holdout', score: 35.12 },
      ],
    },
  };
  assert.equal(validateBaselineRatchet(reportSame, base, base).passed, true);

  const reportBetter = {
    capability: {
      overallScore: 60.0,
      dimensions: [
        { id: 'acoustic_headroom', score: 82.0 },
        { id: 'unseen_hygiene_holdout', score: 38.0 },
      ],
    },
  };
  const ratcheted = {
    schemaVersion: 2,
    capability: {
      overallScore: 60.0,
      overallMinScore: 60.0,
      overallMaxDrop: 0,
      dimensions: {
        acoustic_headroom: { score: 82.0, minScore: 82.0, maxDrop: 0 },
        unseen_hygiene_holdout: { score: 38.0, minScore: 38.0, maxDrop: 0 },
      },
    },
  };
  assert.equal(validateBaselineRatchet(reportBetter, ratcheted, base).passed, true);

  const lowered = structuredClone(base);
  lowered.capability.dimensions.acoustic_headroom.score = 80.0;
  assert.equal(validateBaselineRatchet(reportSame, lowered, base).passed, false);

  const inflated = structuredClone(base);
  inflated.capability.overallScore = 65.0;
  assert.equal(validateBaselineRatchet(reportSame, inflated, base).passed, false);

  const loosened = structuredClone(base);
  loosened.capability.overallMaxDrop = 2.0;
  assert.equal(validateBaselineRatchet(reportSame, loosened, base).passed, false);

  const removed = structuredClone(base);
  delete removed.capability.dimensions.unseen_hygiene_holdout;
  assert.equal(validateBaselineRatchet(reportSame, removed, base).passed, false);
});

test('PR workflow files and strict CI eval configuration are present and wired correctly', () => {
  const repoRoot = fs.existsSync(path.join(ROOT_DIR, '.github')) ? ROOT_DIR : path.resolve(ROOT_DIR, '..', '..');
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/eval.yml'), 'utf8');
  for (const snippet of [
    'Code & Unit Checks',
    'Eval Gate (No Regressions)',
    '--strict',
    '--baseline',
    '--verify-pr-baseline',
    'scripts/ci-hygiene.mjs',
    'install --omit=dev',
    '<!-- polyglot-eval-scorecard -->',
  ]) {
    assert.ok(workflow.includes(snippet), `expected .github/workflows/eval.yml to contain ${snippet}`);
  }
  for (const rel of [
    '.github/pull_request_template.md',
    'AGENTS.md',
    'CONTRIBUTING.md',
    'scripts/ci-hygiene.mjs',
    'scripts/pr-workflow.ps1',
    'scripts/pr-workflow.sh',
  ]) {
    assert.ok(fs.existsSync(path.join(repoRoot, rel)), `missing required workflow file: ${rel}`);
  }
});

test('STT and translation completeness scorers penalize drops, detect missed turns, preserve code-switching, and support worklet-in-the-loop live eval', async () => {
  // 1. Exact 100% alignment
  const exact = computeAlignmentStats('안녕하세요 반갑습니다', '안녕하세요 반갑습니다!');
  assert.equal(exact.deletionRate, 0);
  assert.equal(exact.recall, 100);
  assert.equal(exact.cer, 0);

  // 2. 50% deletion triggers coverage cap
  const halfDrop = computeSttCompletenessScore({
    hypothesis: '안녕하세요',
    reference: '안녕하세요반갑습니다',
    segments: [{ start: 0, end: 2, text: '안녕하세요' }],
    turns: [
      { start: 0, end: 2, speaker: 'A', text: '안녕하세요' },
      { start: 4, end: 6, speaker: 'B', text: '반갑습니다' },
    ],
    source: 'ko',
  });
  assert.equal(halfDrop.deletionRate, 0.5);
  assert.equal(halfDrop.contentRecall, 50);
  assert.equal(halfDrop.coveredTurns, 1);
  assert.equal(halfDrop.missedTurns.length, 1);
  assert.equal(halfDrop.capped, true);
  assert.ok(halfDrop.score <= 50, `expected capped STT score <= 50, got ${halfDrop.score}`);

  // 3. Ideal 100% STT score = 100
  const ideal = computeSttCompletenessScore({
    hypothesis: '안녕하세요 반갑습니다',
    reference: '안녕하세요 반갑습니다',
    segments: [
      { start: 0, end: 2, text: '안녕하세요' },
      { start: 4, end: 6, text: '반갑습니다' },
    ],
    turns: [
      { start: 0, end: 2, speaker: 'A', text: '안녕하세요' },
      { start: 4, end: 6, speaker: 'B', text: '반갑습니다' },
    ],
    source: 'ko',
  });
  assert.equal(ideal.score, 100);
  assert.equal(ideal.capped, false);

  // 4. Turn coverage & translatedSegmentPct
  const tc = computeTurnCoverage(
    [{ start: 0, end: 2, text: '안녕하세요', translation: 'Hello', done: true }],
    [{ start: 0, end: 2, speaker: 'A', text: '안녕하세요' }, { start: 8, end: 11, speaker: 'B', text: '오늘 회의 종료' }],
  );
  assert.equal(tc.coveredTurns, 1);
  assert.equal(tc.translatedSegmentPct, 100);
  assert.equal(tc.missedTurns.length, 1);

  // 5. Code-switch preservation
  const csTurns = [{ start: 10, end: 15, speaker: 'User', text: 'We keep withdraw flag in database.' }];
  assert.equal(computeCodeSwitchPreservation([{ start: 10, end: 15, text: 'We keep withdraw flag in database.', translation: 'We keep withdraw flag in database.' }], csTurns, 'en'), 100);
  assert.equal(computeCodeSwitchPreservation([], csTurns, 'en'), 0);

  // 6. End-to-end evaluateLiveTrack with runThroughWorklet + isolated translation + report formatters
  const track = discoverLiveTracks(ROOT_DIR).find(t => t.id === 'scrum-261223-multispeaker');
  class MockLiveSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; queueMicrotask(() => this.emit('open')); }
    send(raw) {
      if (typeof raw !== 'string') return;
      const msg = JSON.parse(raw);
      if (msg.setup) queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
      if (msg.realtimeInput?.audioStreamEnd) {
        queueMicrotask(() => this.emit('message', JSON.stringify({
          serverContent: { inputTranscription: { text: '예시가 적혀져 있어 가지고', finished: true } },
        })));
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  const combined = await evaluateLiveTrack({
    track,
    key: 'mock-key',
    target: 'en',
    liveMode: 'both',
    noiseMode: 'far-field',
    runThroughWorklet: true,
    useJudge: false,
    pace: Infinity,
    waitAfterStopMs: 80,
    WebSocketImpl: MockLiveSocket,
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const sys = body.systemInstruction?.parts?.[0]?.text || '';
      if (body.contents?.[0]?.parts?.some(p => p.inlineData)) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [
          { start: '00:01.6', end: '00:03.9', speaker: 0, language: 'ko', text: '예시가 적혀져 있어 가지고' },
          { start: '00:04.7', end: '00:07.0', speaker: 1, language: 'ko', text: '지금 프로젝트를 진행하면서' },
          { start: '00:07.8', end: '00:10.0', speaker: 2, language: 'ko', text: '어 저는 솔직히 말씀드리면' },
        ] }) }] } }] }));
      }
      if (/interpreter/i.test(sys)) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ translations: [
          { id: 'seg-off-1', translation: 'Because an example is written down.' },
          { id: 'seg-off-2', translation: 'While working on the current project.' },
          { id: 'seg-off-3', translation: 'Um, to be honest with you.' },
        ] }) }] } }] }));
      }
      if (/summariz/i.test(sys)) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ title: 'S', overview: 'Example project honest.', sections: [], keyPoints: ['example'], actionItems: [], openQuestions: [] }) }] } }] }));
      }
      return new Response('data: {"candidates":[{"content":{"parts":[{"text":"Because an example is written down."}]},"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });

  assert.equal(combined.streamDetail.usedWorklet, true);
  assert.ok(combined.offlineSttScore >= 90, `expected offlineSttScore >= 90, got ${combined.offlineSttScore}`);
  assert.ok(combined.liveSttScore !== null && combined.liveSttScore < combined.offlineSttScore);
  assert.ok(combined.isolatedTranslationScore !== null && combined.isolatedTranslationScore > 0);

  const mockReport = {
    target: 'desktop',
    mode: 'live',
    generatedAt: new Date().toISOString(),
    durationMs: 100,
    passed: true,
    live: {
      liveMode: 'both',
      overallScore: combined.trackScore,
      sttOfflineScore: combined.offlineSttScore,
      sttLiveScore: combined.liveSttScore,
      translationE2eScore: combined.translationScore,
      translationIsolatedScore: combined.isolatedTranslationScore,
      avgRecall: combined.contentRecall,
      avgDeletionRate: combined.deletionRate,
      avgCer: combined.cer,
      avgPurity: combined.purityScore,
      avgRtf: combined.rtf,
      dimensions: [{ id: 'stt_offline_completeness', name: 'Offline STT Completeness', score: combined.offlineSttScore, summary: 'ok' }],
      tracks: [combined],
    },
  };
  assert.match(formatConsoleTable(mockReport), /OffSTT:/);
  assert.match(formatMarkdownReport(mockReport), /\| Track \| Off STT \| Live STT \| Recall \|/);
});

test('live-eval translation judge and isolated translation fall back cleanly on model timeouts', async () => {
  const track = discoverLiveTracks(ROOT_DIR).find(t => t.id === 'scrum-261223-multispeaker');
  const health = new ModelHealthTracker({ cooldownMs: 60000, timeoutCooldownMs: 300000 });
  const judgeModels = [];
  const transRes = await evaluateTranslationQuality({
    segments: [
      { id: 's1', text: '예시가 적혀져 있어 가지고', translation: 'Because an example is written down.', done: true },
    ],
    track,
    source: 'ko',
    target: 'en',
    key: 'mock-key',
    model: 'gemini-3.8-flash',
    modelHealth: health,
    useJudge: true,
    fetchImpl: async url => {
      const m = /models\/([^:]+):generateContent/.exec(String(url));
      const modelName = decodeURIComponent(m?.[1] || '');
      judgeModels.push(modelName);
      if (modelName === 'gemini-3.8-flash') throw new DOMException('timeout', 'TimeoutError');
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ adequacy: 9, fluency: 9, terminology: 8, noHallucination: 10, note: 'fallback ok' }) }] } }],
      }));
    },
  });
  assert.deepEqual(judgeModels, ['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  assert.equal(transRes.judgeScore, 90);

  const isoHealth = new ModelHealthTracker({ cooldownMs: 60000, timeoutCooldownMs: 300000 });
  let turn1Attempts = 0;
  const isoRes = await evaluateIsolatedTranslation({
    track,
    source: 'ko',
    target: 'en',
    key: 'mock-key',
    model: 'gemini-3.5-flash-lite',
    modelHealth: isoHealth,
    useJudge: false,
    fetchImpl: async url => {
      const m = /models\/([^:]+):streamGenerateContent/.exec(String(url));
      const modelName = decodeURIComponent(m?.[1] || '');
      if (turn1Attempts === 0 && modelName === 'gemini-3.5-flash-lite') {
        turn1Attempts++;
        throw new DOMException('transient timeout', 'TimeoutError');
      }
      return new Response('data: {"candidates":[{"content":{"parts":[{"text":"Translated turn."}]},"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  assert.equal(isoRes.skipped, false);
  assert.equal(isoRes.segmentCoverage, 100);
});
