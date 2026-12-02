// The only doorway between the app window and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Map(); // requestId -> callback for streamed Claude events
ipcRenderer.on('claude:event', (_e, requestId, ev) => listeners.get(requestId)?.(ev));

const shortcutHandlers = [];
ipcRenderer.on('shortcut', (_e, name) => shortcutHandlers.forEach((fn) => fn(name)));

// Start a Claude run and stream its events to onEvent until it finishes.
async function stream(channel, payload, onEvent) {
  const requestId = payload.requestId || `r-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  listeners.set(requestId, onEvent || (() => {}));
  try {
    return await ipcRenderer.invoke(channel, { ...payload, requestId });
  } finally {
    listeners.delete(requestId);
  }
}

contextBridge.exposeInMainWorld('paper', {
  config: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),
  loadProject: (id, meta) => ipcRenderer.invoke('project:load', id, meta),
  importSnapshot: (id, base64) => ipcRenderer.invoke('snapshot:import', id, base64),
  writeSnapshotFile: (id, rel, text) => ipcRenderer.invoke('snapshot:writeFile', id, rel, text),
  readSnapshotFile: (id, rel) => ipcRenderer.invoke('snapshot:readFile', id, rel),

  chatHistory: (id) => ipcRenderer.invoke('chat:history', id),
  resetChat: (id) => ipcRenderer.invoke('chat:reset', id),
  sendChat: (payload, onEvent) => stream('chat:send', payload, onEvent),
  setEditState: (id, messageId, index, state) => ipcRenderer.invoke('chat:editState', id, messageId, index, state),
  stop: (requestId) => ipcRenderer.invoke('claude:stop', requestId),

  pickReviewFiles: () => ipcRenderer.invoke('reviews:pickFiles'),
  importComments: (payload, onEvent) => stream('comments:import', payload, onEvent),
  addComment: (id, comment) => ipcRenderer.invoke('comments:add', id, comment),
  updateComment: (id, commentId, patch) => ipcRenderer.invoke('comments:update', id, commentId, patch),
  deleteComment: (id, commentId) => ipcRenderer.invoke('comments:delete', id, commentId),
  logChange: (id, commentId, change) => ipcRenderer.invoke('comments:logChange', id, commentId, change),
  draftResponse: (payload, onEvent) => stream('comments:draftResponse', payload, onEvent),
  exportLetter: (id) => ipcRenderer.invoke('comments:export', id),

  openExternal: (url) => ipcRenderer.invoke('open:external', url),
  openDataFolder: (id) => ipcRenderer.invoke('open:dataFolder', id),
  onShortcut: (fn) => shortcutHandlers.push(fn),
});
