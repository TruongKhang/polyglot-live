'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const WebSocket = require('ws');

const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '../..');

test('packages/core and packages/eval contain all shared source-of-truth modules', () => {
  const expected = [
    'packages/core/package.json',
    'packages/core/core.mjs',
    'packages/core/vad.mjs',
    'packages/core/speech.mjs',
    'packages/core/drive-sync.mjs',
    'packages/core/audio-dsp.mjs',
    'packages/core/audio-worklet.mjs',
    'packages/eval/package.json',
    'packages/eval/scoring.mjs',
    'packages/eval/cases.mjs',
    'packages/eval/references.mjs',
    'packages/eval/live-eval.mjs',
  ];
  for (const rel of expected) {
    assert.ok(fs.existsSync(path.join(repoRoot, rel)), `missing shared module: ${rel}`);
  }
});

test('Desktop CJS shims re-export shared packages/core and packages/eval modules directly', () => {
  const pairs = [
    ['apps/desktop/src/core.cjs', 'packages/core/core.mjs'],
    ['apps/desktop/src/vad.cjs', 'packages/core/vad.mjs'],
    ['apps/desktop/src/drive-sync.cjs', 'packages/core/drive-sync.mjs'],
    ['apps/desktop/eval/scoring.cjs', 'packages/eval/scoring.mjs'],
    ['apps/desktop/eval/cases.cjs', 'packages/eval/cases.mjs'],
    ['apps/desktop/eval/references.cjs', 'packages/eval/references.mjs'],
  ];
  for (const [shimRel, pkgRel] of pairs) {
    const shim = require(path.join(repoRoot, shimRel));
    const pkg = require(path.join(repoRoot, pkgRel));
    for (const key of Object.keys(pkg)) {
      assert.equal(shim[key], pkg[key], `${shimRel}.${key} should match ${pkgRel}.${key}`);
    }
  }
});

test('Desktop SpeechSession subclasses shared SpeechSession and defaults WebSocketImpl to ws', () => {
  const { SpeechSession: BaseSpeechSession } = require(path.join(repoRoot, 'packages/core/speech.mjs'));
  const { SpeechSession } = require('../src/speech.cjs');

  const defaultSession = new SpeechSession({ sttProvider: 'deepgram' }, {}, () => {});
  assert.ok(defaultSession instanceof BaseSpeechSession);
  assert.equal(defaultSession.WebSocketImpl, WebSocket);
  defaultSession.dispose();

  class CustomWs {}
  const customSession = new SpeechSession({
    settings: { sttProvider: 'deepgram' },
    keys: {},
    onEvent: () => {},
    WebSocketImpl: CustomWs,
  });
  assert.ok(customSession instanceof BaseSpeechSession);
  assert.equal(customSession.WebSocketImpl, CustomWs);
  customSession.dispose();
});

test('Desktop electron-builder config bundles packages/core into the ASAR archive', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, 'package.json'), 'utf8'));
  const files = pkg?.build?.files || [];
  const coreEntry = files.find(entry => entry && typeof entry === 'object' && entry.from === '../../packages/core');
  assert.ok(coreEntry, 'expected build.files to map ../../packages/core');
  assert.equal(coreEntry.to, 'packages/core');
});

test('scripts/sync-shared.mjs --check passes and is enforced in eval CI workflow', () => {
  const syncScript = path.join(repoRoot, 'scripts/sync-shared.mjs');
  execFileSync(process.execPath, [syncScript, '--check'], {
    cwd: repoRoot,
    stdio: 'pipe',
    env: process.env,
  });
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/eval.yml'), 'utf8');
  assert.match(workflow, /scripts\/sync-shared\.mjs\s+--check/);
});
