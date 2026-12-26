import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');

let checkedJs = 0;
for (const directory of ['packages', 'scripts']) {
  const dirPath = path.join(root, directory);
  if (!fs.existsSync(dirPath)) continue;
  for (const rel of fs.readdirSync(dirPath, { recursive: true })) {
    const relStr = String(rel);
    if (!/\.(mjs|cjs|js)$/.test(relStr)) continue;
    const fullPath = path.join(dirPath, relStr);
    if (!fs.statSync(fullPath).isFile()) continue;
    execFileSync(process.execPath, ['--check', fullPath], {
      stdio: 'inherit',
      env: process.env,
    });
    checkedJs++;
  }
}

const jsonCandidates = [
  'package.json',
  'packages/core/package.json',
  'packages/eval/package.json',
];

let checkedJson = 0;
for (const rel of jsonCandidates) {
  const fullPath = path.join(root, rel);
  if (!fs.existsSync(fullPath)) continue;
  JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  checkedJson++;
}

console.log(`Shared packages & scripts checks passed (${checkedJs} JS/MJS/CJS files, ${checkedJson} JSON files).`);
