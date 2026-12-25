'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ID_RE = /^conv-[a-z0-9-]{1,64}$/i;
const FLUSH_THRESHOLD_BYTES = 32 * 1024;
const MIN_RECORDING_SEC = 0.3;
const MAX_RECORDING_BYTES = 500 * 1024 * 1024;

const ALLOWED_AUDIO_MIMES = Object.freeze({
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/aac': 'aac',
});

const EXT_TO_MIME = Object.freeze({
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  webm: 'audio/webm',
  flac: 'audio/flac',
  aac: 'audio/aac',
});

const ALLOWED_EXTS = Object.freeze(Object.keys(EXT_TO_MIME));

function assertValidConversationId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new Error('Invalid conversation ID.');
  }
  return id;
}

function canonicalMime(mimeType, ext = '') {
  const cleanMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
  if (cleanMime && Object.hasOwn(ALLOWED_AUDIO_MIMES, cleanMime)) {
    if (cleanMime === 'audio/x-wav' || cleanMime === 'audio/wave') return 'audio/wav';
    if (cleanMime === 'audio/x-m4a' || cleanMime === 'audio/m4a') return 'audio/mp4';
    if (cleanMime === 'audio/mp3') return 'audio/mpeg';
    if (cleanMime === 'audio/x-flac') return 'audio/flac';
    return cleanMime;
  }
  const cleanExt = String(ext || '').replace(/^\./, '').trim().toLowerCase();
  return EXT_TO_MIME[cleanExt] || '';
}

function mimeToExt(mimeType, fallbackName = '') {
  const cleanMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
  if (cleanMime && Object.hasOwn(ALLOWED_AUDIO_MIMES, cleanMime)) {
    return ALLOWED_AUDIO_MIMES[cleanMime];
  }
  const nameExt = typeof fallbackName === 'string'
    ? path.extname(fallbackName).replace(/^\./, '').toLowerCase()
    : '';
  return Object.hasOwn(EXT_TO_MIME, nameExt) ? nameExt : 'wav';
}

function normalizeAudioMeta(input) {
  if (!input || typeof input !== 'object') return null;
  const ext = typeof input.ext === 'string' && Object.hasOwn(EXT_TO_MIME, input.ext.replace(/^\./, '').toLowerCase())
    ? input.ext.replace(/^\./, '').toLowerCase()
    : mimeToExt(input.mimeType, input.originalName);
  const mimeType = canonicalMime(input.mimeType, ext) || EXT_TO_MIME[ext] || 'audio/wav';
  const sizeBytes = Number.isFinite(input.sizeBytes) && input.sizeBytes >= 0 ? Math.floor(input.sizeBytes) : 0;
  const durationSec = Number.isFinite(input.durationSec) && input.durationSec >= 0 ? Number(input.durationSec.toFixed(2)) : 0;
  const sampleRate = Number.isFinite(input.sampleRate) && input.sampleRate > 0 ? Math.round(input.sampleRate) : 16000;
  const channels = Number.isInteger(input.channels) && input.channels > 0 && input.channels <= 8 ? input.channels : 1;
  const source = input.source === 'imported' ? 'imported' : 'recorded';
  const originalName = typeof input.originalName === 'string' ? path.basename(input.originalName).slice(0, 180) : '';
  return {
    mimeType,
    ext,
    sizeBytes,
    durationSec,
    sampleRate,
    channels,
    source,
    ...(originalName ? { originalName } : {}),
  };
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.alloc(0);
}

function writeWavHeader(fd, dataSize, sampleRate, channels) {
  const header = Buffer.allocUnsafe(44);
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);
  fs.writeSync(fd, header, 0, 44, 0);
}

class SessionAudioRecorder {
  constructor(recordingsDir, sampleRate = 16000, channels = 1, options = {}) {
    this.recordingsDir = recordingsDir;
    this.sampleRate = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 16000;
    this.channels = Number.isInteger(channels) && channels > 0 && channels <= 8 ? channels : 1;
    this.maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_RECORDING_BYTES;
    this.flushThreshold = Number.isFinite(options.flushThreshold) && options.flushThreshold > 0
      ? options.flushThreshold
      : FLUSH_THRESHOLD_BYTES;
    this.filePath = '';
    this.fd = null;
    this.pending = [];
    this.pendingBytes = 0;
    this.dataBytes = 0;
    this.finalized = false;
    this.discarded = false;
  }

  ensureOpen() {
    if (this.fd !== null) return;
    fs.mkdirSync(this.recordingsDir, { recursive: true });
    const rand = crypto.randomBytes(4).toString('hex');
    this.filePath = path.join(this.recordingsDir, `_active-${Date.now()}-${rand}.wav`);
    this.fd = fs.openSync(this.filePath, 'w+', 0o600);
    writeWavHeader(this.fd, 0, this.sampleRate, this.channels);
  }

  append(chunk) {
    if (this.finalized || this.discarded) return;
    const raw = toBuffer(chunk);
    const frameBytes = this.channels * 2;
    const alignedLen = raw.byteLength - (raw.byteLength % frameBytes);
    if (alignedLen <= 0) return;
    const remaining = this.maxBytes - (this.dataBytes + this.pendingBytes);
    if (remaining <= 0) return;
    const cappedLen = Math.min(alignedLen, remaining - (remaining % frameBytes));
    if (cappedLen <= 0) return;

    const copy = Buffer.from(raw.subarray(0, cappedLen));
    this.pending.push(copy);
    this.pendingBytes += copy.byteLength;
    if (this.pendingBytes >= this.flushThreshold) {
      this.flush();
    }
  }

  flush() {
    if (this.finalized || this.discarded || this.pendingBytes === 0) return;
    this.ensureOpen();
    const merged = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending, this.pendingBytes);
    fs.writeSync(this.fd, merged, 0, merged.byteLength, 44 + this.dataBytes);
    this.dataBytes += merged.byteLength;
    this.pending = [];
    this.pendingBytes = 0;
  }

  getDurationSec() {
    const totalData = this.dataBytes + this.pendingBytes;
    const bytesPerSec = this.sampleRate * this.channels * 2;
    return bytesPerSec > 0 ? totalData / bytesPerSec : 0;
  }

  hasAudio() {
    return !this.discarded && this.getDurationSec() >= MIN_RECORDING_SEC;
  }

  finalize() {
    if (this.finalized || this.discarded) return null;
    if (!this.hasAudio()) {
      this.discard();
      return null;
    }
    this.flush();
    writeWavHeader(this.fd, this.dataBytes, this.sampleRate, this.channels);
    fs.closeSync(this.fd);
    this.fd = null;
    this.finalized = true;
    const durationSec = Number((this.dataBytes / (this.sampleRate * this.channels * 2)).toFixed(2));
    return {
      filePath: this.filePath,
      mimeType: 'audio/wav',
      ext: 'wav',
      sizeBytes: 44 + this.dataBytes,
      durationSec,
      sampleRate: this.sampleRate,
      channels: this.channels,
      source: 'recorded',
    };
  }

  discard() {
    if (this.discarded) return;
    this.discarded = true;
    this.pending = [];
    this.pendingBytes = 0;
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch {}
      this.fd = null;
    }
    if (this.filePath) {
      try { fs.unlinkSync(this.filePath); } catch {}
      this.filePath = '';
    }
  }
}

class AudioStore {
  constructor(recordingsDir) {
    this.recordingsDir = path.resolve(recordingsDir);
  }

  ensureDir() {
    fs.mkdirSync(this.recordingsDir, { recursive: true });
  }

  safePath(filename) {
    const resolved = path.resolve(this.recordingsDir, path.basename(filename));
    const prefix = this.recordingsDir.endsWith(path.sep) ? this.recordingsDir : `${this.recordingsDir}${path.sep}`;
    if (!resolved.startsWith(prefix)) {
      throw new Error('Invalid audio file path.');
    }
    return resolved;
  }

  removeOtherExtensions(id, keepExt) {
    for (const ext of ALLOWED_EXTS) {
      if (ext === keepExt) continue;
      const target = this.safePath(`${id}.${ext}`);
      try { fs.unlinkSync(target); } catch {}
    }
  }

  attachTempFile(id, tempInfo) {
    assertValidConversationId(id);
    if (!tempInfo || !tempInfo.filePath || !fs.existsSync(tempInfo.filePath)) {
      throw new Error('Temporary recording file not found.');
    }
    this.ensureDir();
    const ext = 'wav';
    const destPath = this.safePath(`${id}.${ext}`);
    this.removeOtherExtensions(id, ext);
    try {
      fs.renameSync(tempInfo.filePath, destPath);
    } catch {
      fs.copyFileSync(tempInfo.filePath, destPath);
      try { fs.unlinkSync(tempInfo.filePath); } catch {}
    }
    const stat = fs.statSync(destPath);
    return normalizeAudioMeta({
      ...tempInfo,
      ext,
      mimeType: 'audio/wav',
      sizeBytes: stat.size,
      source: 'recorded',
    });
  }

  saveBuffer(id, data, meta = {}) {
    assertValidConversationId(id);
    const buffer = toBuffer(data);
    if (buffer.byteLength === 0) {
      throw new Error('Audio data is empty.');
    }
    const ext = mimeToExt(meta.mimeType, meta.originalName);
    const mimeType = canonicalMime(meta.mimeType, ext);
    if (!mimeType || !Object.hasOwn(EXT_TO_MIME, ext)) {
      throw new Error('Unsupported audio file format.');
    }
    this.ensureDir();
    const destPath = this.safePath(`${id}.${ext}`);
    const tmpPath = this.safePath(`.${id}-${Date.now()}.tmp`);
    this.removeOtherExtensions(id, ext);
    fs.writeFileSync(tmpPath, buffer, { mode: 0o600 });
    fs.renameSync(tmpPath, destPath);
    return normalizeAudioMeta({
      ...meta,
      ext,
      mimeType,
      sizeBytes: buffer.byteLength,
    });
  }

  resolveFile(id, audioMeta = null) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const candidates = [];
    if (audioMeta?.ext && Object.hasOwn(EXT_TO_MIME, audioMeta.ext)) {
      candidates.push(audioMeta.ext);
    }
    for (const ext of ALLOWED_EXTS) {
      if (!candidates.includes(ext)) candidates.push(ext);
    }
    for (const ext of candidates) {
      const filePath = this.safePath(`${id}.${ext}`);
      try {
        const stat = fs.statSync(filePath);
        if (stat.isFile()) {
          return {
            filePath,
            ext,
            mimeType: canonicalMime(audioMeta?.mimeType, ext) || EXT_TO_MIME[ext],
            sizeBytes: stat.size,
          };
        }
      } catch { /* continue */ }
    }
    return null;
  }

  readBuffer(id, audioMeta = null) {
    const resolved = this.resolveFile(id, audioMeta);
    if (!resolved) return null;
    return {
      ...resolved,
      bytes: fs.readFileSync(resolved.filePath),
    };
  }

  remove(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return false;
    let removed = false;
    for (const ext of ALLOWED_EXTS) {
      const filePath = this.safePath(`${id}.${ext}`);
      try {
        fs.unlinkSync(filePath);
        removed = true;
      } catch {}
    }
    return removed;
  }

  cleanupStaleTemps(maxAgeMs = 0) {
    let entries;
    try {
      entries = fs.readdirSync(this.recordingsDir);
    } catch {
      return 0;
    }
    const now = Date.now();
    let count = 0;
    for (const name of entries) {
      if (!/^_active-.*\.wav$/i.test(name) && !name.endsWith('.tmp')) continue;
      const full = this.safePath(name);
      try {
        if (maxAgeMs > 0) {
          const stat = fs.statSync(full);
          if (now - stat.mtimeMs < maxAgeMs) continue;
        }
        fs.unlinkSync(full);
        count++;
      } catch {}
    }
    return count;
  }
}

module.exports = {
  ALLOWED_AUDIO_MIMES,
  EXT_TO_MIME,
  normalizeAudioMeta,
  SessionAudioRecorder,
  AudioStore,
};
