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
  setWorkspace: (id, workspace) => ipcRenderer.invoke('workspace:set', id, workspace),
  importSnapshot: (id, base64) => ipcRenderer.invoke('snapshot:import', id, base64),
  writeSnapshotFile: (id, rel, text) => ipcRenderer.invoke('snapshot:writeFile', id, rel, text),
  readSnapshotFile: (id, rel) => ipcRenderer.invoke('snapshot:readFile', id, rel),

  // `workspace` is 'review' or 'draft': each has its own conversation.
  chatHistory: (id, workspace) => ipcRenderer.invoke('chat:history', id, workspace),
  resetChat: (id, workspace) => ipcRenderer.invoke('chat:reset', id, workspace),
  sendChat: (payload, onEvent) => stream('chat:send', payload, onEvent),
  setEditState: (id, messageId, index, state, workspace) => ipcRenderer.invoke('chat:editState', id, messageId, index, state, workspace),
  setTaskState: (id, messageId, index, state) => ipcRenderer.invoke('chat:taskState', id, messageId, index, state),
  stop: (requestId) => ipcRenderer.invoke('claude:stop', requestId),

  // `list` is 'comments' (reviewer comments, Review) or 'tasks' (revision plan, Draft).
  pickReviewFiles: (list) => ipcRenderer.invoke('reviews:pickFiles', list),
  importComments: (payload, onEvent) => stream('comments:import', payload, onEvent),
  planTasks: (payload, onEvent) => stream('tasks:plan', payload, onEvent),
  addComment: (id, comment, list) => ipcRenderer.invoke('comments:add', id, comment, list),
  updateComment: (id, commentId, patch, list) => ipcRenderer.invoke('comments:update', id, commentId, patch, list),
  deleteComment: (id, commentId, list) => ipcRenderer.invoke('comments:delete', id, commentId, list),
  deleteComments: (id, commentIds, list) => ipcRenderer.invoke('comments:deleteMany', id, commentIds, list),
  logChange: (id, commentId, change, list) => ipcRenderer.invoke('comments:logChange', id, commentId, change, list),
  draftResponse: (payload, onEvent) => stream('comments:draftResponse', payload, onEvent),
  exportLetter: (id, list) => ipcRenderer.invoke('comments:export', id, list),

  // The Structure view. `open` holds the text of files edited since the last copy, by path.
  structure: (id, open) => ipcRenderer.invoke('structure:get', id, open),
  findTopics: (payload, onEvent) => stream('structure:findTopics', payload, onEvent),
  setTopics: (id, topics) => ipcRenderer.invoke('structure:setTopics', id, topics),
  exportStructure: (id, image) => ipcRenderer.invoke('structure:export', id, image),

  openExternal: (url) => ipcRenderer.invoke('open:external', url),
  openDataFolder: (id) => ipcRenderer.invoke('open:dataFolder', id),
  onShortcut: (fn) => shortcutHandlers.push(fn),
});
