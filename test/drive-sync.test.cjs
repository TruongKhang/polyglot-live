'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DRIVE_SCOPE,
  generatePkcePair,
  deriveIosRedirectUri,
  buildGoogleAuthUrl,
  exchangeAuthCode,
  refreshAccessToken,
  GoogleDriveClient,
  DriveSyncManager,
} = require('../src/drive-sync.cjs');
const { HistoryStore } = require('../src/history.cjs');
const { AudioStore } = require('../src/audio-store.cjs');
const { normalizeSettings } = require('../src/core.cjs');

test('PKCE, auth URL, iOS redirect URI derivation, and normalizeSettings Drive fields work properly', async () => {
  const pkce = await generatePkcePair();
  assert.ok(pkce.verifier.length >= 43);
  assert.ok(pkce.challenge.length >= 43);
  assert.notEqual(pkce.verifier, pkce.challenge);
  assert.ok(pkce.state.length >= 16);

  const authUrl = new URL(buildGoogleAuthUrl({
    clientId: '12345-abc.apps.googleusercontent.com',
    redirectUri: 'http://127.0.0.1:4567/oauth2callback',
    codeChallenge: pkce.challenge,
    state: pkce.state,
  }));
  assert.equal(authUrl.origin, 'https://accounts.google.com');
  assert.equal(authUrl.searchParams.get('scope'), DRIVE_SCOPE);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authUrl.searchParams.get('access_type'), 'offline');
  assert.equal(authUrl.searchParams.get('state'), pkce.state);

  const ios = deriveIosRedirectUri('12345-abc.apps.googleusercontent.com');
  assert.equal(ios.scheme, 'com.googleusercontent.apps.12345-abc');
  assert.equal(ios.redirectUri, 'com.googleusercontent.apps.12345-abc:/oauth2redirect');
  assert.throws(() => deriveIosRedirectUri('invalid-client-id'), /valid Google OAuth Client ID/);

  const settings = normalizeSettings({ googleDriveClientId: '  123-xyz.apps.googleusercontent.com\n ', googleDriveSyncEnabled: false });
  assert.equal(settings.googleDriveClientId, '123-xyz.apps.googleusercontent.com');
  assert.equal(settings.googleDriveSyncEnabled, false);
  assert.equal(normalizeSettings({}).googleDriveSyncEnabled, true);
});

test('exchangeAuthCode and refreshAccessToken handle success and invalid_grant authExpired', async () => {
  const tokens = await exchangeAuthCode({
    code: 'auth-code-1',
    clientId: 'cid.apps.googleusercontent.com',
    clientSecret: 'sec',
    codeVerifier: 'ver',
    redirectUri: 'http://127.0.0.1:9999/oauth2callback',
    fetchImpl: async (_url, opts) => {
      assert.match(String(opts.body), /grant_type=authorization_code/);
      assert.match(String(opts.body), /client_secret=sec/);
      return new Response(JSON.stringify({
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_in: 3600,
      }), { status: 200 });
    },
  });
  assert.equal(tokens.accessToken, 'access-1');
  assert.equal(tokens.refreshToken, 'refresh-1');
  assert.ok(tokens.expiresAt > Date.now() + 3000_000);

  const refreshed = await refreshAccessToken({
    refreshToken: 'refresh-1',
    clientId: 'cid.apps.googleusercontent.com',
    fetchImpl: async () => new Response(JSON.stringify({ access_token: 'access-2', expires_in: 1800 }), { status: 200 }),
  });
  assert.equal(refreshed.accessToken, 'access-2');
  assert.equal(refreshed.refreshToken, 'refresh-1');

  await assert.rejects(
    refreshAccessToken({
      refreshToken: 'revoked',
      clientId: 'cid.apps.googleusercontent.com',
      fetchImpl: async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
    }),
    err => err.authExpired === true,
  );
});

test('GoogleDriveClient handles folder creation, resumable multi-chunk upload with 308 Range, download, and trash', async () => {
  const ranges = [];
  const calls = [];
  const chunkSize = 256 * 1024;
  const totalBytes = chunkSize * 2 + 1234;
  const payload = Buffer.alloc(totalBytes, 7);

  const client = new GoogleDriveClient({
    getAccessToken: async () => 'tok-123',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, method: opts.method || 'GET' });
      if (u.includes('/drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (u.includes('/drive/v3/files?fields=id,name') && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        return new Response(JSON.stringify({ id: `folder-${body.name}`, name: body.name }), { status: 200 });
      }
      if (u.includes('uploadType=resumable') && opts.method === 'POST') {
        return new Response('', { status: 200, headers: { location: 'https://upload.example/session-1' } });
      }
      if (u === 'https://upload.example/session-1' && opts.method === 'PUT') {
        const range = opts.headers['Content-Range'];
        ranges.push(range);
        const match = range.match(/bytes (\d+)-(\d+)\/(\d+)/);
        const end = Number(match[2]);
        if (end + 1 < totalBytes) {
          return new Response('', { status: 308, headers: { Range: `bytes=0-${end}` } });
        }
        return new Response(JSON.stringify({ id: 'drive-audio-99', name: 'conv-1.wav' }), { status: 200 });
      }
      if (u.includes('/files/drive-audio-99?alt=media')) {
        return new Response(payload, { status: 200 });
      }
      if (u.includes('/files/drive-audio-99') && opts.method === 'PATCH') {
        return new Response(JSON.stringify({ id: 'drive-audio-99', trashed: true }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const hierarchy = await client.ensureFolderHierarchy(null);
  assert.deepEqual(hierarchy, {
    rootId: 'folder-Polyglot Live',
    conversationsId: 'folder-conversations',
    recordingsId: 'folder-recordings',
  });

  const progress = [];
  const uploaded = await client.uploadBinaryResumable({
    folderId: hierarchy.recordingsId,
    name: 'conv-1.wav',
    mimeType: 'audio/wav',
    bytes: payload,
    chunkSize,
    onProgress: p => progress.push(p.percent),
  });
  assert.equal(uploaded.id, 'drive-audio-99');
  assert.equal(ranges.length, 3);
  assert.equal(progress.at(-1), 100);

  const downloaded = await client.downloadBinaryFile('drive-audio-99');
  assert.equal(downloaded.byteLength, totalBytes);
  assert.equal(await client.trashFile('drive-audio-99'), true);
});

test('DriveSyncManager reconciles local push, remote-only pull (on-demand audio), conflict resolution, ensureLocalAudio, and pendingDeletes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polyglot-drive-sync-'));
  try {
    const historyStore = new HistoryStore(path.join(dir, 'history.json'), 100);
    const audioStore = new AudioStore(path.join(dir, 'recordings'));

    // Mock Google Drive backend in memory
    let nextId = 1;
    const remoteFiles = new Map(); // id -> { id, name, parents, mimeType, modifiedTime, appProperties, bytes, trashed }
    const makeId = p => `${p}-${nextId++}`;

    const mockFetch = async (url, opts = {}) => {
      const u = String(url);
      const method = opts.method || 'GET';

      if (u.includes('/about?')) {
        return new Response(JSON.stringify({ user: { emailAddress: 'me@example.com', displayName: 'Me' } }), { status: 200 });
      }
      if (u.includes('/drive/v3/files?q=')) {
        const parsedUrl = new URL(u);
        const q = parsedUrl.searchParams.get('q') || '';
        const nameMatch = q.match(/name='([^']+)'/);
        const parentMatch = q.match(/'([^']+)' in parents/);
        const files = [...remoteFiles.values()].filter(f => {
          if (f.trashed) return false;
          if (nameMatch && f.name !== nameMatch[1]) return false;
          if (parentMatch && !f.parents.includes(parentMatch[1])) return false;
          if (q.includes('folder') && f.mimeType !== 'application/vnd.google-apps.folder') return false;
          return true;
        });
        return new Response(JSON.stringify({ files }), { status: 200 });
      }
      if (u.includes('/drive/v3/files?fields=id,name') && method === 'POST') {
        const meta = JSON.parse(opts.body);
        const id = makeId('fld');
        remoteFiles.set(id, { id, name: meta.name, mimeType: meta.mimeType, parents: meta.parents || [], trashed: false });
        return new Response(JSON.stringify({ id, name: meta.name }), { status: 200 });
      }
      if (u.includes('uploadType=multipart')) {
        const raw = Buffer.isBuffer(opts.body) ? opts.body.toString('utf8') : String(opts.body);
        const parts = raw.split(/\r\n\r\n/);
        const meta = JSON.parse(parts[1].split(/\r\n--/)[0]);
        const jsonBody = parts[2].split(/\r\n--/)[0];
        const fileMatch = u.match(/\/files\/([^?]+)/);
        const id = fileMatch ? decodeURIComponent(fileMatch[1]) : makeId('convf');
        const prev = remoteFiles.get(id);
        remoteFiles.set(id, {
          id,
          name: meta.name,
          mimeType: 'application/json',
          parents: meta.parents || prev?.parents || [],
          appProperties: meta.appProperties || {},
          modifiedTime: new Date().toISOString(),
          bytes: Buffer.from(jsonBody, 'utf8'),
          trashed: false,
        });
        return new Response(JSON.stringify({ id, name: meta.name, appProperties: meta.appProperties }), { status: 200 });
      }
      if (u.includes('uploadType=resumable')) {
        const meta = JSON.parse(opts.body);
        const id = makeId('audf');
        remoteFiles.set(id, {
          id,
          name: meta.name,
          mimeType: meta.mimeType || 'audio/wav',
          parents: meta.parents || [],
          appProperties: meta.appProperties || {},
          modifiedTime: new Date().toISOString(),
          bytes: Buffer.alloc(0),
          trashed: false,
        });
        return new Response('', { status: 200, headers: { location: `https://upload.example/${id}` } });
      }
      if (u.startsWith('https://upload.example/') && method === 'PUT') {
        const id = u.split('/').pop();
        const f = remoteFiles.get(id);
        f.bytes = Buffer.from(opts.body);
        return new Response(JSON.stringify({ id, name: f.name }), { status: 200 });
      }
      const mediaMatch = u.match(/\/files\/([^?]+)\?alt=media/);
      if (mediaMatch) {
        const f = remoteFiles.get(decodeURIComponent(mediaMatch[1]));
        if (!f || f.trashed) return new Response('missing', { status: 404 });
        return new Response(f.bytes, { status: 200 });
      }
      const fileOpMatch = u.match(/\/files\/([^?]+)/);
      if (fileOpMatch && method === 'GET') {
        const f = remoteFiles.get(decodeURIComponent(fileOpMatch[1]));
        if (!f || f.trashed) return new Response('missing', { status: 404 });
        return new Response(JSON.stringify({ id: f.id, trashed: f.trashed }), { status: 200 });
      }
      if (fileOpMatch && method === 'PATCH') {
        const f = remoteFiles.get(decodeURIComponent(fileOpMatch[1]));
        if (f) f.trashed = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('unhandled', { status: 404 });
    };

    let savedAuth = null;
    let savedState = { folders: null, pendingDeletes: {}, lastSyncAt: '' };
    const events = [];

    const mgr = new DriveSyncManager({
      historyStore,
      audioStore,
      loadAuth: () => savedAuth,
      saveAuth: a => { savedAuth = a; },
      clearAuth: () => { savedAuth = null; },
      loadSyncState: () => savedState,
      saveSyncState: s => { savedState = s; },
      getClientConfig: () => ({ clientId: 'cid.apps.googleusercontent.com', clientSecret: '', syncEnabled: true }),
      emit: e => events.push(e),
      fetchImpl: mockFetch,
    });

    await mgr.connectWithTokens({ accessToken: 'tok-live', refreshToken: 'ref-live', expiresAt: Date.now() + 3600_000 });
    assert.equal(mgr.getStatus().email, 'me@example.com');
    const folders = savedState.folders;

    // 1. Seed a local-only conversation with audio
    const wavBytes = Buffer.alloc(1000, 42);
    const localAudio = audioStore.saveBuffer('conv-local-1', wavBytes, { mimeType: 'audio/wav', durationSec: 1, source: 'recorded' });
    historyStore.save({
      id: 'conv-local-1',
      title: 'Local Meeting',
      updatedAt: '2026-12-25T10:00:00.000Z',
      endedAt: '2026-12-25T10:00:00.000Z',
      segments: [{ id: 's1', text: '안녕하세요', translation: 'Hello', start: 0, end: 1 }],
      audio: localAudio,
    });

    // 2. Seed a remote-only conversation + audio (audio must NOT auto-download!)
    const remoteAudioBytes = Buffer.alloc(2048, 99);
    const rAudioId = makeId('audf');
    remoteFiles.set(rAudioId, {
      id: rAudioId,
      name: 'conv-remote-1.wav',
      mimeType: 'audio/wav',
      parents: [folders.recordingsId],
      appProperties: { polyglotId: 'conv-remote-1', polyglotType: 'audio' },
      modifiedTime: '2026-12-25T10:05:00.000Z',
      bytes: remoteAudioBytes,
      trashed: false,
    });
    const rConvId = makeId('convf');
    remoteFiles.set(rConvId, {
      id: rConvId,
      name: 'conv-remote-1.json',
      mimeType: 'application/json',
      parents: [folders.conversationsId],
      appProperties: { polyglotId: 'conv-remote-1', polyglotType: 'conversation', polyglotUpdatedAt: '2026-12-25T10:05:00.000Z' },
      modifiedTime: '2026-12-25T10:05:00.000Z',
      bytes: Buffer.from(JSON.stringify({
        id: 'conv-remote-1',
        title: 'From iPhone',
        updatedAt: '2026-12-25T10:05:00.000Z',
        endedAt: '2026-12-25T10:05:00.000Z',
        duration: 5,
        source: 'ko',
        target: 'en',
        segments: [{ id: 'r1', text: '아이폰 회의', translation: 'iPhone meeting', start: 0, end: 5 }],
        audio: { mimeType: 'audio/wav', ext: 'wav', sizeBytes: 2048, durationSec: 5, source: 'recorded' },
      })),
      trashed: false,
    });

    // 3. Seed conflict: local older, remote newer
    historyStore.save({
      id: 'conv-conflict',
      title: 'Old Local Title',
      updatedAt: '2026-12-25T09:00:00.000Z',
      endedAt: '2026-12-25T09:00:00.000Z',
      segments: [{ id: 'c1', text: 'old', translation: 'old', start: 0, end: 1 }],
    });
    const cConvId = makeId('convf');
    remoteFiles.set(cConvId, {
      id: cConvId,
      name: 'conv-conflict.json',
      mimeType: 'application/json',
      parents: [folders.conversationsId],
      appProperties: { polyglotId: 'conv-conflict', polyglotType: 'conversation', polyglotUpdatedAt: '2026-12-25T11:00:00.000Z' },
      modifiedTime: '2026-12-25T11:00:00.000Z',
      bytes: Buffer.from(JSON.stringify({
        id: 'conv-conflict',
        title: 'Newer Remote Title',
        updatedAt: '2026-12-25T11:00:00.000Z',
        endedAt: '2026-12-25T09:00:00.000Z',
        segments: [{ id: 'c1', text: 'new', translation: 'new', start: 0, end: 1 }],
      })),
      trashed: false,
    });

    const res = await mgr.syncNow();
    assert.equal(res.uploaded, 1);
    assert.equal(res.downloaded, 2);

    // Local-only pushed with audio
    const localAfter = historyStore.get('conv-local-1');
    assert.ok(localAfter.cloud?.conversationFileId);
    assert.ok(localAfter.cloud?.audioFileId);

    // Remote-only pulled metadata WITHOUT downloading audio binary
    const pulled = historyStore.get('conv-remote-1');
    assert.equal(pulled.title, 'From iPhone');
    assert.equal(pulled.cloud?.audioFileId, rAudioId);
    assert.equal(audioStore.resolveFile('conv-remote-1'), null);

    // Conflict kept newer remote version
    assert.equal(historyStore.get('conv-conflict').title, 'Newer Remote Title');

    // On-demand download caches audio locally
    const downloadedAudio = await mgr.ensureLocalAudio('conv-remote-1');
    assert.equal(downloadedAudio.bytes.byteLength, 2048);
    assert.ok(audioStore.resolveFile('conv-remote-1'));

    // Queue delete trashes remote conversation + audio
    historyStore.remove('conv-local-1');
    await mgr.queueDelete('conv-local-1', localAfter.cloud);
    assert.equal(remoteFiles.get(localAfter.cloud.conversationFileId).trashed, true);
    assert.equal(remoteFiles.get(localAfter.cloud.audioFileId).trashed, true);
    assert.deepEqual(savedState.pendingDeletes, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
