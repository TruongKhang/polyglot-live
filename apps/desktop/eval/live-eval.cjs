'use strict';

const WebSocket = require('ws');
const shared = require('../../../packages/eval/live-eval.mjs');

module.exports = {
  ...shared,
  evaluateLiveStreamTrack: (opts = {}) => shared.evaluateLiveStreamTrack({
    WebSocketImpl: WebSocket,
    ...opts,
  }),
  evaluateLiveTrack: (opts = {}) => shared.evaluateLiveTrack({
    WebSocketImpl: WebSocket,
    ...opts,
  }),
  runLiveAudioEval: (opts = {}) => shared.runLiveAudioEval({
    WebSocketImpl: WebSocket,
    ...opts,
  }),
};
