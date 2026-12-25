'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
for (const directory of ['src', 'scripts', 'test', 'eval']) {
  const dirPath = path.join(root, directory);
  if (!fs.existsSync(dirPath)) continue;
  for (const file of fs.readdirSync(dirPath, { recursive: true })) {
    if (/\.(cjs|js)$/.test(file)) {
      execFileSync(process.execPath, ['--check', path.join(dirPath, file)], { stdio: 'inherit' });
    }
  }
}
console.log('JavaScript syntax checks passed.');
