import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const checkOnly = process.argv.includes('--check');

function normalizeLf(text) {
  return text.replace(/\r\n/g, '\n');
}

function header(srcName) {
  return [
    `// AUTO-GENERATED FROM packages/core/${srcName} — DO NOT EDIT DIRECTLY.`,
    `// Edit packages/core/${srcName} and run: node scripts/sync-shared.mjs`,
    '',
  ].join('\n');
}

function readCore(srcName) {
  return normalizeLf(fs.readFileSync(path.join(root, 'packages/core', srcName), 'utf8'));
}

function toIosEsm(srcName) {
  const src = readCore(srcName);
  const rewritten = src.replace(/from\s+(['"])(\.\/[^'"]+)\.mjs\1/g, 'from $1$2.js$1');
  return header(srcName) + rewritten;
}

function toDesktopAudioDspUmd() {
  const srcName = 'audio-dsp.mjs';
  const src = readCore(srcName).trimEnd();
  const exportRe = /\nexport\s*\{[^}]+\};\s*$/;
  if (!exportRe.test(src)) {
    throw new Error(`Expected trailing export block in packages/core/${srcName}`);
  }
  const body = src.replace(exportRe, '').trimEnd();
  const indented = body.split('\n').map(line => (line.length ? `  ${line}` : '')).join('\n');
  return [
    header(srcName).trimEnd(),
    '(function initPolyglotAudioDSP() {',
    "  'use strict';",
    '',
    indented,
    '',
    "  if (typeof module !== 'undefined' && module.exports) {",
    '    module.exports = api;',
    '  }',
    '})();',
    '',
  ].join('\n');
}

function toDesktopAudioWorkletClassic() {
  const srcName = 'audio-worklet.mjs';
  const src = readCore(srcName).trimEnd();
  const exportRe = /\nexport\s*\{\s*PcmGateCore\s*\};\s*$/;
  if (!exportRe.test(src)) {
    throw new Error(`Expected trailing export block in packages/core/${srcName}`);
  }
  const body = src.replace(exportRe, '').trimEnd();
  return `${header(srcName)}${body}\n`;
}

const targets = [
  { dest: 'apps/ios/www/js/core.js', generate: () => toIosEsm('core.mjs') },
  { dest: 'apps/ios/www/js/vad.js', generate: () => toIosEsm('vad.mjs') },
  { dest: 'apps/ios/www/js/speech.js', generate: () => toIosEsm('speech.mjs') },
  { dest: 'apps/ios/www/js/drive-sync.js', generate: () => toIosEsm('drive-sync.mjs') },
  { dest: 'apps/ios/www/js/audio-dsp.js', generate: () => toIosEsm('audio-dsp.mjs') },
  { dest: 'apps/ios/www/js/audio-worklet.js', generate: () => toIosEsm('audio-worklet.mjs') },
  { dest: 'apps/desktop/src/ui/audio-dsp.js', generate: toDesktopAudioDspUmd },
  { dest: 'apps/desktop/src/ui/audio-worklet.js', generate: toDesktopAudioWorkletClassic },
];

if (checkOnly) {
  const drifted = [];
  for (const target of targets) {
    const full = path.join(root, target.dest);
    const expected = normalizeLf(target.generate());
    if (!fs.existsSync(full)) {
      drifted.push(`${target.dest} (missing)`);
      continue;
    }
    const actual = normalizeLf(fs.readFileSync(full, 'utf8'));
    if (actual !== expected) {
      drifted.push(target.dest);
    }
  }
  if (drifted.length > 0) {
    console.error('Shared core sync check FAILED — generated files drifted from packages/core/:');
    for (const item of drifted) {
      console.error(`  - ${item}`);
    }
    console.error('Run: node scripts/sync-shared.mjs');
    process.exit(1);
  }
  console.log(`Shared core sync check passed (${targets.length}/${targets.length} generated files up to date).`);
} else {
  for (const target of targets) {
    const full = path.join(root, target.dest);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, normalizeLf(target.generate()), 'utf8');
  }
  console.log(`Synced ${targets.length} generated files from packages/core/.`);
}
