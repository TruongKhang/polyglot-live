'use strict';

const fs = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');

const packagedPath = path.resolve(__dirname, '../packages/core/speech.mjs');
const workspacePath = path.resolve(__dirname, '../../../packages/core/speech.mjs');
const { SpeechSession: BaseSpeechSession } = require(fs.existsSync(packagedPath) ? packagedPath : workspacePath);

class SpeechSession extends BaseSpeechSession {
  constructor(settingsOrOptions = {}, keysArg, emitArg, depsArg = {}) {
    if (
      typeof emitArg !== 'function'
      && keysArg === undefined
      && emitArg === undefined
      && settingsOrOptions
      && typeof settingsOrOptions === 'object'
      && ('settings' in settingsOrOptions || 'keys' in settingsOrOptions || 'onEvent' in settingsOrOptions || 'emit' in settingsOrOptions)
    ) {
      super({ WebSocketImpl: WebSocket, ...settingsOrOptions });
    } else {
      super(settingsOrOptions, keysArg, emitArg, { WebSocketImpl: WebSocket, ...(depsArg || {}) });
    }
  }
}

module.exports = { SpeechSession };
