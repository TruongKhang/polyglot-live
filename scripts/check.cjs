'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
for (const directory of ['src', 'scripts', 'test', 'eval']) {
  for (const file of fs.readdirSync(directory, { recursive: true })) {
    if (/\.(cjs|js)$/.test(file)) execFileSync(process.execPath, ['--check', path.join(directory, file)], { stdio: 'inherit' });
  }
}
console.log('JavaScript syntax checks passed.');
