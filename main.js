// Paper Review: Overleaf on the left, reviewer comments and a Claude chat on the right.
// This is Electron's main process: it owns the window, keeps Overleaf's login in its own
// persistent browser session, stores per-project state, and runs Claude Code.
import { app, BrowserWindow, ipcMain, protocol, net, session, shell, dialog } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProjectStore, newId, readJson, writeJson } from './lib/store.js';
import { askClaude } from './lib/claude.js';
import { SYSTEM_PROMPT, MODES, modeRules, COMMENTS_SCHEMA, commentsPrompt, responsePrompt } from './lib/prompts.js';
import { extractSnapshot, listFiles, isTextFile, readText, writeText, readingOrder, paperPosition, locate } from './lib/paper.js';
import { letterMarkdown, letterLatex } from './lib/letter.js';

const appDir = path.dirname(fileURLToPath(import.meta.url));
const OVERLEAF_PARTITION = 'persist:overleaf';
const DEFAULT_CONFIG = { overleafUrl: 'https://www.overleaf.com' };

app.setName('Paper Review');
// Tests (and anyone wanting a second, separate setup) can keep data elsewhere.
if (process.env.PAPER_REVIEW_DATA) app.setPath('userData', path.resolve(process.env.PAPER_REVIEW_DATA));
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const dataRoot = () => app.getPath('userData');
const configPath = () => path.join(dataRoot(), 'config.json');

async function loadConfig() {
  return { ...DEFAULT_CONFIG, ...(await readJson(configPath())) };
}

// ---------- Serving the app's own pages ----------

// app://paper-review/... maps to a few folders inside the app and nothing else.
const ROUTES = {
  '/vendor/marked/': 'node_modules/marked/lib/',
  '/vendor/dompurify/': 'node_modules/dompurify/dist/',
  '/lib/': 'lib/',
  '/': 'renderer/',
};

function serveApp() {
  protocol.handle('app', (req) => {
    const { pathname } = new URL(req.url);
    const prefix = Object.keys(ROUTES).find((p) => pathname.startsWith(p));
    const base = path.join(appDir, ROUTES[prefix]);
    const rel = decodeURIComponent(pathname.slice(prefix.length)) || 'index.html';
    const file = path.resolve(base, rel);
    if (!file.startsWith(base)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

// ---------- Overleaf's browser session ----------

function setUpOverleafSession() {
  const ses = session.fromPartition(OVERLEAF_PARTITION);
  // Present as ordinary Chrome; some sign-in pages (Google's in particular) refuse embedded browsers.
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|paper-review|Paper Review)\/\S+/gi, ''));
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'notifications'].includes(permission));
  });
}

app.on('web-contents-created', (_e, contents) => {
  if (contents.getType() === 'webview') {
    // Links and pop-ups from Overleaf: sign-in windows stay in the app; everything else
    // opens in your normal browser.
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\/(accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|orcid\.org)\//.test(url)) {
        return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 720, webPreferences: { partition: OVERLEAF_PARTITION } } };
      }
      if (/^https?:/.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    // Shortcuts that work while typing in Overleaf.
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !(input.meta || input.control) || !input.shift) return;
      const key = input.key.toLowerCase();
      if (key === 'j' || key === 'k') {
        event.preventDefault();
        contents.hostWebContents?.send('shortcut', key === 'j' ? 'polish-selection' : 'focus-chat');
      }
    });
  } else if (contents.getType() === 'window') {
    contents.on('will-attach-webview', (_ev, prefs, params) => {
      delete prefs.preload;
      prefs.nodeIntegration = false;
      prefs.contextIsolation = true;
      prefs.sandbox = true;
      params.partition = OVERLEAF_PARTITION;
    });
  }
});

// ---------- Window ----------

let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1680,
    height: 1000,
    minWidth: 900,
    minHeight: 600,
    title: 'Paper Review',
    show: !process.env.PAPER_REVIEW_HIDDEN,
    backgroundColor: '#f7f7f5',
    webPreferences: {
      preload: path.join(appDir, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      webviewTag: true,
    },
  });
  win.loadURL('app://paper-review/index.html');
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('app://')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  serveApp();
  setUpOverleafSession();
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('window-all-closed', () => app.quit());

// ---------- Projects ----------

const stores = new Map();
async function storeFor(projectId) {
  if (!stores.has(projectId)) stores.set(projectId, await new ProjectStore(dataRoot(), projectId).init());
  return stores.get(projectId);
}

// Recompute where each comment sits in the paper, from its quoted passage.
async function placeComments(store, data) {
  const files = await listFiles(store.snapshotDir);
  if (!files.length) return data;
  const order = await readingOrder(store.snapshotDir, files);
  data.mainFile = order.main;
  const texts = new Map();
  for (const c of data.comments) {
    if (!c.location?.file || !c.location.quote) { if (c.location) c.location.found = false; continue; }
    if (!texts.has(c.location.file)) texts.set(c.location.file, await readText(store.snapshotDir, c.location.file).catch(() => null));
    const text = texts.get(c.location.file);
    const offset = text == null ? -1 : locate(text, c.location.quote);
    c.location.found = offset >= 0;
    if (offset >= 0) c.location.position = paperPosition(order, c.location.file, offset);
  }
  return data;
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await fn(event, ...args);
    } catch (err) {
      console.error(`${channel}:`, err);
      throw new Error(err.message);
    }
  });
}

handle('config:get', () => loadConfig());
handle('config:set', async (_e, patch) => {
  const config = { ...(await loadConfig()), ...patch };
  if (patch.overleafUrl !== undefined) {
    const url = new URL(String(patch.overleafUrl));
    if (url.protocol !== 'https:' && url.hostname !== 'localhost') throw new Error('The Overleaf address must start with https://');
    config.overleafUrl = url.origin;
  }
  await writeJson(configPath(), config);
  return config;
});

handle('project:load', async (_e, projectId, meta = {}) => {
  const store = await storeFor(projectId);
  const data = await store.update((d) => {
    if (meta.name) d.projectName = meta.name;
    if (meta.origin) d.origin = meta.origin;
  });
  return { state: data, chat: await store.loadChat(), files: await listFiles(store.snapshotDir) };
});

// ---------- Snapshot ----------

handle('snapshot:import', async (_e, projectId, base64) => {
  const store = await storeFor(projectId);
  const files = await extractSnapshot(Buffer.from(base64, 'base64'), store.snapshotDir);
  const data = await store.update(async (d) => {
    d.lastSync = new Date().toISOString();
    await placeComments(store, d);
  });
  return { files, state: data };
});

handle('snapshot:writeFile', async (_e, projectId, rel, text) => {
  const store = await storeFor(projectId);
  if (!isTextFile(rel)) return false;
  await writeText(store.snapshotDir, rel, String(text));
  return true;
});

handle('snapshot:readFile', async (_e, projectId, rel) => {
  const store = await storeFor(projectId);
  return readText(store.snapshotDir, rel);
});

// ---------- Claude runs ----------

const running = new Map(); // requestId -> handle

function run(event, requestId, options) {
  return new Promise((resolve) => {
    const h = askClaude({
      ...options,
      onEvent: (ev) => {
        if (!event.sender.isDestroyed()) event.sender.send('claude:event', requestId, ev);
        if (ev.type === 'done') { running.delete(requestId); resolve(ev); }
      },
    });
    running.set(requestId, h);
  });
}

handle('claude:stop', (_e, requestId) => { running.get(requestId)?.stop(); return true; });

handle('chat:history', async (_e, projectId) => (await storeFor(projectId)).loadChat());

handle('chat:reset', async (_e, projectId) => {
  const store = await storeFor(projectId);
  await store.updateChat((c) => { c.sessionId = null; c.messages = []; });
  return true;
});

handle('chat:send', async (event, { projectId, requestId, mode, prompt, display, contextLabel, model }) => {
  if (!MODES[mode]) throw new Error(`Unknown mode: ${mode}`);
  if (model && !/^[\w.[\]-]+$/.test(model)) throw new Error('Invalid model name');
  const store = await storeFor(projectId);
  const chat = await store.loadChat();
  const fullPrompt = `${modeRules(mode)}\n\n${prompt}`;
  const done = await run(event, requestId, {
    cwd: store.snapshotDir,
    prompt: fullPrompt,
    sessionId: chat.sessionId,
    model: model || undefined,
    systemPrompt: SYSTEM_PROMPT,
    addDirs: [store.reviewsDir],
  });
  const at = new Date().toISOString();
  await store.updateChat((c) => {
    if (done.sessionId) c.sessionId = done.sessionId;
    c.messages.push({ id: newId(), role: 'user', text: display, contextLabel: contextLabel || null, mode, at });
    if (done.text) c.messages.push({ id: requestId, role: 'assistant', text: done.text, mode, at, edits: {} });
  });
  return { ok: true, stopped: !!done.stopped };
});

// Remember what happened to each proposed edit (applied, skipped, undone...), so the chat
// shows it again after a restart and nothing is applied twice.
handle('chat:editState', async (_e, projectId, messageId, index, editState) => {
  const store = await storeFor(projectId);
  await store.updateChat((c) => {
    const m = c.messages.find((x) => x.id === messageId);
    if (m) { m.edits = m.edits || {}; m.edits[index] = editState; }
  });
  return true;
});

// ---------- Reviewer comments ----------

handle('reviews:pickFiles', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choose reviewer reports',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Reviewer reports', extensions: ['pdf', 'txt', 'md', 'tex', 'eml'] }],
  });
  return res.canceled ? [] : res.filePaths;
});

handle('comments:import', async (event, { projectId, requestId, text, filePaths = [], model }) => {
  const store = await storeFor(projectId);
  const copied = [];
  for (const f of filePaths) {
    const target = path.join(store.reviewsDir, path.basename(f));
    await fs.copyFile(f, target);
    copied.push(target);
  }
  const done = await run(event, requestId, {
    cwd: store.snapshotDir,
    prompt: commentsPrompt({ pastedText: text, sourceFiles: copied }),
    model: model || undefined,
    jsonSchema: COMMENTS_SCHEMA,
    addDirs: [store.reviewsDir],
  });
  if (done.stopped) return { ok: false, stopped: true };
  const parsed = done.structured?.comments;
  if (!Array.isArray(parsed)) throw new Error('Claude did not return a list of comments. Try again, or paste the reports as text.');
  const data = await store.update(async (d) => {
    const taken = new Set(d.comments.map((c) => c.id));
    for (const c of parsed) {
      let id = String(c.id || 'C').trim();
      for (let n = 2; taken.has(id); n++) id = `${c.id}-${n}`;
      taken.add(id);
      d.comments.push({
        id,
        reviewer: String(c.reviewer || 'Reviewer'),
        text: String(c.text || ''),
        summary: String(c.summary || ''),
        kind: c.kind || 'minor',
        location: c.file ? { file: String(c.file).replace(/^\.?\//, ''), quote: String(c.quote || ''), section: String(c.section || '') } : (c.section ? { file: '', quote: '', section: String(c.section) } : null),
        status: 'open',
        response: '',
        changes: [],
        added: new Date().toISOString(),
      });
    }
    await placeComments(store, d);
  });
  return { ok: true, state: data, count: parsed.length };
});

handle('comments:add', async (_e, projectId, comment) => {
  const store = await storeFor(projectId);
  return store.update(async (d) => {
    const n = d.comments.filter((c) => c.id.startsWith('N.')).length + 1;
    d.comments.push({
      id: `N.${n}`, reviewer: String(comment.reviewer || 'Note'), text: String(comment.text || ''), summary: '', kind: comment.kind || 'minor',
      location: comment.location || null, status: 'open', response: '', changes: [], added: new Date().toISOString(),
    });
    await placeComments(store, d);
  });
});

const EDITABLE = ['status', 'response', 'text', 'summary', 'kind', 'location'];
handle('comments:update', async (_e, projectId, id, patch) => {
  const store = await storeFor(projectId);
  return store.update(async (d) => {
    const c = d.comments.find((x) => x.id === id);
    if (!c) return;
    for (const k of EDITABLE) if (k in patch) c[k] = patch[k];
    if ('location' in patch) await placeComments(store, d);
  });
});

handle('comments:delete', async (_e, projectId, id) => {
  const store = await storeFor(projectId);
  return store.update((d) => { d.comments = d.comments.filter((c) => c.id !== id); });
});

handle('comments:logChange', async (_e, projectId, id, change) => {
  const store = await storeFor(projectId);
  return store.update((d) => {
    const c = d.comments.find((x) => x.id === id);
    if (!c) return;
    c.changes = c.changes || [];
    if (change.undo) c.changes = c.changes.filter((x) => x.key !== change.key);
    else c.changes.push({ key: change.key, file: change.file, why: change.why || '', before: change.before, after: change.after, at: new Date().toISOString() });
  });
});

handle('comments:draftResponse', async (event, { projectId, requestId, id, model }) => {
  const store = await storeFor(projectId);
  const data = await store.load();
  const comment = data.comments.find((c) => c.id === id);
  if (!comment) throw new Error('That comment no longer exists.');
  const done = await run(event, requestId, {
    cwd: store.snapshotDir,
    prompt: responsePrompt({ comment, changes: comment.changes || [], current: comment.response }),
    model: model || undefined,
    systemPrompt: 'You help an academic author write a response-to-reviewers letter. The paper\'s LaTeX source is in the working directory.',
  });
  return { ok: !done.stopped, text: done.text?.trim() ?? '' };
});

handle('comments:export', async (_e, projectId) => {
  const store = await storeFor(projectId);
  const data = await store.load();
  const safeName = (data.projectName || 'paper').replace(/[^\w.-]+/g, '-').slice(0, 60);
  const res = await dialog.showSaveDialog(win, {
    title: 'Save response letter',
    defaultPath: path.join(app.getPath('documents'), `${safeName}-response.tex`),
    filters: [{ name: 'LaTeX', extensions: ['tex'] }, { name: 'Markdown', extensions: ['md'] }],
  });
  if (res.canceled || !res.filePath) return null;
  const sorted = [...data.comments];
  const body = res.filePath.endsWith('.md') ? letterMarkdown(data.projectName, sorted) : letterLatex(data.projectName, sorted);
  await fs.writeFile(res.filePath, body);
  shell.showItemInFolder(res.filePath);
  return res.filePath;
});

// ---------- Misc ----------

handle('open:external', (_e, url) => { if (/^https?:/.test(url)) shell.openExternal(url); return true; });
handle('open:dataFolder', async (_e, projectId) => {
  const dir = projectId ? (await storeFor(projectId)).dir : dataRoot();
  await shell.openPath(dir);
  return dir;
});
