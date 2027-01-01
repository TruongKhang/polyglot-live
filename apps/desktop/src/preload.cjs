'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const invoke = async (channel, data) => {
  const result = await ipcRenderer.invoke(channel, data);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};
contextBridge.exposeInMainWorld('polyglot', {
  settings: () => invoke('settings:get'),
  saveSettings: data => invoke('settings:save', data),
  setNoiseMode: mode => invoke('settings:noiseMode', mode),
  forgetKeys: () => invoke('settings:forget'),
  testConnection: () => invoke('settings:test'),
  start: data => invoke('speech:start', data),
  audio: (buffer, rawBuffer) => ipcRenderer.send('speech:audio', buffer, rawBuffer),
  pause: () => invoke('speech:pause'),
  resume: () => invoke('speech:resume'),
  stop: () => invoke('speech:stop'),
  hasPendingAudio: () => invoke('speech:hasPendingAudio'),
  reset: () => invoke('speech:reset'),
  setTarget: target => invoke('speech:target', target),
  setSource: source => invoke('speech:source', source),
  setTwoWay: twoWay => invoke('speech:twoWay', Boolean(twoWay)),
  setLanguages: data => invoke('speech:languages', data),
  retry: id => invoke('speech:retry', id),
  pin: value => invoke('window:pin', value),
  openKeyPage: provider => invoke('external:open', provider),
  export: data => invoke('transcript:export', data),
  listHistory: () => invoke('history:list'),
  getHistory: id => invoke('history:get', id),
  saveHistory: data => invoke('history:save', data),
  getAudioUrl: id => invoke('history:audioUrl', id),
  exportAudio: id => invoke('history:exportAudio', id),
  refineHistoryFromAudio: data => invoke('history:refineAudio', data),
  restoreOriginalScript: id => invoke('history:restoreOriginal', id),
  importAudio: data => invoke('history:importAudio', data),
  summarizeHistory: (id, options) => invoke(
    'history:summarize',
    typeof id === 'object' && id !== null
      ? id
      : (typeof options === 'string'
        ? { id, level: options }
        : { id, ...(options && typeof options === 'object' ? options : {}) }),
  ),
  deleteHistory: id => invoke('history:delete', id),
  driveStatus: () => invoke('drive:status'),
  driveSignIn: data => invoke('drive:signIn', data),
  driveSignOut: () => invoke('drive:signOut'),
  driveSync: () => invoke('drive:sync'),
  downloadAudioFromDrive: id => invoke('drive:downloadAudio', id),
  onEvent: callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('app:event', listener);
    return () => ipcRenderer.removeListener('app:event', listener);
  },
});
