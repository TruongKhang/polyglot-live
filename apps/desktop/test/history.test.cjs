'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HistoryStore, sanitizeConversation } = require('../src/history.cjs');
const { SessionAudioRecorder, AudioStore } = require('../src/audio-store.cjs');

test('sanitizeConversation normalizes fields, speaker counts, and segment bounds', () => {
  const clean = sanitizeConversation({
    id: 'bad id!',
    source: 'ko',
    target: 'en',
    duration: -5,
    segments: [
      { id: 's1', text: '  안녕  ', translation: 'Hello', speaker: 0, language: 'ko', target: 'en', start: 1, end: 2, final: true, done: true, refined: true },
      { id: 's2', text: '   ', translation: 'ignored' },
      { id: 's3', text: 'Hi', translation: 'Hi', speaker: 1, language: 'en', target: 'en', start: 3, end: 4, final: true, done: true },
    ],
    summary: { status: 'ready', title: 'Greeting', overview: 'Said hello.', keyPoints: ['Greeted'], actionItems: [] },
  });

  assert.match(clean.id, /^conv-/);
  assert.equal(clean.duration, 0);
  assert.equal(clean.captionCount, 2);
  assert.equal(clean.speakerCount, 2);
  assert.equal(clean.segments[0].text, '안녕');
  assert.equal(clean.segments[0].refined, true);
  assert.equal(clean.title, 'Greeting');
});

test('HistoryStore persists, sorts newest-first, updates summaries, evicts old entries, and handles corrupt JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polyglot-history-'));
  const file = path.join(dir, 'history.json');

  try {
    const store = new HistoryStore(file, 2);
    assert.deepEqual(store.list(), []);

    const first = store.save({
      id: 'conv-1',
      title: 'First chat',
      createdAt: '2026-12-17T10:00:00.000Z',
      endedAt: '2026-12-17T10:05:00.000Z',
      duration: 300,
      source: 'ko',
      target: 'en',
      segments: [{ id: 'a', text: '안녕', translation: 'Hello', start: 0, end: 1, final: true, done: true }],
      summary: { status: 'pending' },
    });

    const second = store.save({
      id: 'conv-2',
      title: 'Second chat',
      createdAt: '2026-12-17T11:00:00.000Z',
      endedAt: '2026-12-17T11:10:00.000Z',
      duration: 600,
      source: 'vi',
      target: 'en',
      segments: [{ id: 'b', text: 'Xin chào', translation: 'Hello', start: 0, end: 1, final: true, done: true }],
      summary: { status: 'pending' },
    });

    const reloaded = new HistoryStore(file, 2);
    const listed = reloaded.list();
    assert.deepEqual(listed.map(i => i.id), [second.id, first.id]);
    assert.match(listed[1].searchText, /안녕/);
    assert.match(listed[0].searchText, /Xin chào/);

    const updated = reloaded.updateSummary('conv-1', {
      status: 'ready',
      title: 'Design Review Kickoff',
      overview: 'Reviewed the design.',
      keyPoints: ['Approved layout'],
      actionItems: ['Share mockups'],
    });
    assert.equal(updated.title, 'Design Review Kickoff');
    assert.equal(reloaded.get('conv-1').summary.overview, 'Reviewed the design.');

    // Adding a 3rd entry evicts the oldest entry beyond maxEntries=2.
    reloaded.save({
      id: 'conv-3',
      title: 'Third chat',
      endedAt: '2026-12-17T12:00:00.000Z',
      segments: [{ id: 'c', text: 'Test', translation: 'Test', start: 0, end: 1 }],
    });
    assert.equal(reloaded.list().length, 2);
    assert.equal(reloaded.remove('conv-3'), true);
    assert.equal(reloaded.remove('missing'), false);

    fs.writeFileSync(file, '{corrupt json', 'utf8');
    assert.deepEqual(reloaded.list(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HistoryStore caches multiple summary levels non-destructively and migrates legacy records', () => {
  const legacy = sanitizeConversation({
    id: 'conv-legacy',
    title: 'Legacy Chat',
    segments: [{ id: 's1', text: 'Hi', translation: 'Hi', start: 0, end: 1 }],
    summary: { status: 'ready', title: 'Legacy Summary', overview: 'Old format summary.', keyPoints: ['One'] },
  });
  assert.equal(legacy.summary.level, 'standard');
  assert.equal(legacy.summary.levels.standard.status, 'ready');
  assert.equal(legacy.summary.levels.standard.overview, 'Old format summary.');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polyglot-history-levels-'));
  const file = path.join(dir, 'history.json');
  try {
    const store = new HistoryStore(file, 10);
    store.save({
      id: 'conv-multi',
      title: 'Fallback Title',
      endedAt: '2026-12-22T10:00:00.000Z',
      segments: [{ id: 's1', text: 'Discussion', translation: 'Discussion', start: 0, end: 60 }],
      summary: { status: 'pending' },
    });

    const withStandard = store.updateSummary('conv-multi', {
      level: 'standard',
      status: 'ready',
      title: 'Product Roadmap Review',
      overview: 'Standard overview paragraph.',
      sections: [{ heading: 'Q1 Goals', timeRange: '00:00 – 01:00', summary: 'Aligned on goals.', bullets: ['Ship v2'] }],
      keyPoints: ['Ship v2'],
      actionItems: ['Finalize specs'],
      openQuestions: ['Pricing tier?'],
    });
    assert.equal(withStandard.title, 'Product Roadmap Review');
    assert.equal(withStandard.summary.levels.standard.sections.length, 1);

    const longOverview = 'A'.repeat(6500);
    const withDetailed = store.updateSummary('conv-multi', {
      level: 'detailed',
      status: 'ready',
      title: 'Detailed Product Roadmap Review',
      overview: longOverview,
      sections: [{ heading: 'Deep Dive', timeRange: '00:00 – 01:00', summary: 'Detailed notes.', bullets: ['Detail 1', 'Detail 2'] }],
      keyPoints: Array.from({ length: 16 }, (_, i) => `Point ${i + 1}`),
      actionItems: Array.from({ length: 14 }, (_, i) => `Action ${i + 1}`),
      openQuestions: ['Risk A?', 'Risk B?'],
    });
    assert.equal(withDetailed.summary.overview.length, 6500);
    assert.equal(withDetailed.summary.keyPoints.length, 16);
    assert.equal(withDetailed.summary.actionItems.length, 14);
    assert.equal(withDetailed.summary.levels.standard.overview, 'Standard overview paragraph.');
    assert.equal(withDetailed.summary.levels.detailed.sections[0].heading, 'Deep Dive');

    // A failed attempt on brief must NOT overwrite title, standard, or detailed caches, or list overview.
    const afterFailedBrief = store.updateSummary('conv-multi', {
      level: 'brief',
      status: 'failed',
      error: 'Gemini busy.',
    });
    assert.equal(afterFailedBrief.title, 'Detailed Product Roadmap Review');
    assert.equal(afterFailedBrief.summary.levels.brief.status, 'failed');
    assert.equal(afterFailedBrief.summary.levels.standard.status, 'ready');
    assert.equal(afterFailedBrief.summary.levels.detailed.status, 'ready');

    const listed = store.list();
    assert.equal(listed[0].summaryStatus, 'ready');
    assert.equal(listed[0].overview, 'Standard overview paragraph.');
    assert.match(listed[0].searchText, /Deep Dive/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionAudioRecorder streams WAV with valid patched header, discards short clips, and cleans up', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polyglot-rec-'));
  try {
    // 1. Short clip (< 0.3s) returns null and removes temp file
    const shortRec = new SessionAudioRecorder(dir, 16000, 1);
    shortRec.append(Buffer.alloc(16000 * 2 * 0.1));
    assert.equal(shortRec.hasAudio(), false);
    assert.equal(shortRec.finalize(), null);
    assert.equal(fs.readdirSync(dir).length, 0);

    // 2. Multi-chunk recording across 32 KB flush threshold produces valid RIFF/WAVE
    const rec = new SessionAudioRecorder(dir, 16000, 1);
    const chunkA = Buffer.alloc(24000, 1); // 0.75s
    const chunkB = Buffer.alloc(24000, 2); // 0.75s (crosses 32 KB flush)
    rec.append(chunkA);
    rec.append(chunkB);
    assert.equal(rec.hasAudio(), true);
    const info = rec.finalize();
    assert.ok(info);
    assert.equal(info.mimeType, 'audio/wav');
    assert.equal(info.ext, 'wav');
    assert.equal(info.sizeBytes, 44 + 48000);
    assert.equal(info.durationSec, 1.5);
    const wav = fs.readFileSync(info.filePath);
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wav.readUInt32LE(4), 36 + 48000);
    assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(wav.subarray(36, 40).toString('ascii'), 'data');
    assert.equal(wav.readUInt32LE(40), 48000);

    // 3. Discard cleans up temp file
    const disc = new SessionAudioRecorder(dir, 16000, 1, { flushThreshold: 1024 });
    disc.append(Buffer.alloc(16000, 3));
    const tempPath = disc.filePath;
    assert.ok(fs.existsSync(tempPath));
    disc.discard();
    assert.equal(fs.existsSync(tempPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AudioStore manages files safely, cleans stale temps, and HistoryStore calls onRemove and updateSegments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polyglot-audio-store-'));
  const recDir = path.join(dir, 'recordings');
  const histFile = path.join(dir, 'history.json');
  const removedIds = [];
  try {
    const audioStore = new AudioStore(recDir);
    const historyStore = new HistoryStore(histFile, 2, {
      onRemove: id => {
        removedIds.push(id);
        audioStore.remove(id);
      },
    });

    // Stale temp cleanup
    fs.mkdirSync(recDir, { recursive: true });
    fs.writeFileSync(path.join(recDir, '_active-123-abcd.wav'), 'stale');
    fs.writeFileSync(path.join(recDir, '.conv-1-99.tmp'), 'stale');
    assert.equal(audioStore.cleanupStaleTemps(), 2);

    // Attach temp WAV & save record
    const rec = new SessionAudioRecorder(recDir, 16000, 1);
    rec.append(Buffer.alloc(16000 * 2));
    const meta1 = audioStore.attachTempFile('conv-a1', rec.finalize());
    historyStore.save({
      id: 'conv-a1',
      title: 'Meeting A',
      endedAt: '2026-12-20T10:00:00.000Z',
      duration: 1,
      segments: [{ id: 's1', text: 'old', translation: 'old', start: 0, end: 1 }],
      audio: meta1,
      summary: { status: 'ready', level: 'standard', overview: 'Old summary.' },
    });

    // Save imported buffer
    const meta2 = audioStore.saveBuffer('conv-a2', Buffer.from('FAKE_M4A_DATA'), {
      mimeType: 'audio/m4a',
      originalName: 'scrum.m4a',
      durationSec: 12,
      source: 'imported',
    });
    assert.equal(meta2.ext, 'm4a');
    assert.equal(meta2.mimeType, 'audio/mp4');
    historyStore.save({
      id: 'conv-a2',
      title: 'Meeting B',
      endedAt: '2026-12-20T11:00:00.000Z',
      duration: 12,
      segments: [{ id: 's2', text: 'b', translation: 'b', start: 0, end: 2 }],
      audio: meta2,
    });

    const list = historyStore.list();
    assert.equal(list[0].hasAudio, true);
    assert.equal(list[0].audioRefined, false);

    // updateSegments updates transcript, speaker count, audioRefined, and resets summary
    const refined = historyStore.updateSegments('conv-a1', [
      { text: '안녕하세요', translation: 'Hello', speaker: 0, language: 'ko', start: 0, end: 2 },
      { text: '반갑습니다', translation: 'Nice to meet you', speaker: 1, language: 'ko', start: 2, end: 5 },
    ]);
    assert.equal(refined.audioRefined, true);
    assert.ok(refined.audioRefinedAt);
    assert.equal(refined.captionCount, 2);
    assert.equal(refined.speakerCount, 2);
    assert.equal(refined.duration, 5);
    assert.equal(refined.summary.status, 'pending');
    assert.deepEqual(refined.summary.levels, {});
    assert.equal(refined.originalSegments.length, 1);
    assert.equal(refined.originalSegments[0].text, 'old');
    assert.equal(refined.originalDuration, 1);

    // Second refinement preserves the ORIGINAL live script (not the first refinement).
    const refinedAgain = historyStore.updateSegments('conv-a1', [
      { text: '두번째', translation: 'Second', speaker: 0, language: 'ko', start: 0, end: 8 },
    ]);
    assert.equal(refinedAgain.originalSegments.length, 1);
    assert.equal(refinedAgain.originalSegments[0].text, 'old');

    // restoreOriginalSegments swaps back cleanly and clears backup.
    const restored = historyStore.restoreOriginalSegments('conv-a1');
    assert.equal(restored.audioRefined, false);
    assert.equal(restored.audioRefinedAt, '');
    assert.equal(restored.segments.length, 1);
    assert.equal(restored.segments[0].text, 'old');
    assert.equal(restored.duration, 1);
    assert.deepEqual(restored.originalSegments, []);
    assert.equal(restored.originalDuration, 0);
    assert.equal(restored.summary.status, 'pending');
    assert.equal(historyStore.restoreOriginalSegments('conv-a1'), null);

    // Saving a 3rd entry evicts oldest (conv-a2) — wait: conv-a1 was saved first, so conv-a1 is oldest in unshift order!
    historyStore.save({
      id: 'conv-a3',
      title: 'Meeting C',
      endedAt: '2026-12-20T12:00:00.000Z',
      segments: [{ id: 's3', text: 'c', translation: 'c', start: 0, end: 1 }],
    });
    assert.equal(removedIds.includes('conv-a1'), true);
    assert.equal(audioStore.resolveFile('conv-a1'), null);

    // Reject path traversal
    assert.throws(() => audioStore.saveBuffer('../evil', Buffer.from('x'), { mimeType: 'audio/wav' }), /Invalid conversation ID/);
    assert.equal(audioStore.resolveFile('../evil'), null);

    // Delete triggers onRemove
    assert.equal(historyStore.remove('conv-a2'), true);
    assert.equal(audioStore.resolveFile('conv-a2'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
