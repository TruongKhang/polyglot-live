'use strict';

const fs = require('node:fs');
const path = require('node:path');

const packagedPath = path.resolve(__dirname, '../packages/core/vad.mjs');
const workspacePath = path.resolve(__dirname, '../../../packages/core/vad.mjs');
module.exports = require(fs.existsSync(packagedPath) ? packagedPath : workspacePath);
