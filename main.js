// Paper Review: Overleaf on the left, reviewer comments (Review) or your revision plan (Draft)
// and a Claude chat on the right.
// This is Electron's main process: it owns the window, keeps Overleaf's login in its own
// persistent browser session, stores per-project state, and runs Claude Code.
import { app, BrowserWindow, ipcMain, protocol, net, session, shell, dialog } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProjectStore, newId, readJson, writeJson } from './lib/store.js';
import { askClaude } from './lib/claude.js';
import { SYSTEM_PROMPTS, WORKSPACES, MODES, modeRules, TASK_BLOCK_RULES, COMMENTS_SCHEMA, commentsPrompt, responsePrompt, TASKS_SCHEMA, planPrompt, TOPICS_SCHEMA, topicsPrompt } from './lib/prompts.js';
import { extractSnapshot, listFiles, isTextFile, readText, writeText, readingOrder, readTexFiles, paperPosition, locate } from './lib/paper.js';
import { buildStructure, cleanTopics } from './lib/structure.js';
import { MAX_TOPICS } from './lib/structure-svg.js';
import { letterMarkdown, letterLatex, revisionLogMarkdown } from './lib/letter.js';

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

// Reviewer comments live in `comments` (Review), revision tasks in `tasks` (Draft). Both have
// the same shape, so the same handlers serve both; `list` says which one a call is about.
const LISTS = ['comments', 'tasks'];
function listOf(data, list = 'comments') {
  if (!LISTS.includes(list)) throw new Error(`Unknown list: ${list}`);
  data[list] = data[list] || [];
  return data[list];
}
const checkWorkspace = (ws = 'review') => {
  if (!WORKSPACES.includes(ws)) throw new Error(`Unknown workspace: ${ws}`);
  return ws;
};

// Recompute where each comment and task sits in the paper, from its quoted passage.
async function placeComments(store, data) {
  const files = await listFiles(store.snapshotDir);
  if (!files.length) return data;
  const order = await readingOrder(store.snapshotDir, files);
  data.mainFile = order.main;
  const texts = new Map();
  for (const c of [...(data.comments || []), ...(data.tasks || [])]) {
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
  return { state: data, chat: await store.loadChat(data.workspace), files: await listFiles(store.snapshotDir) };
});

// Switch between Review (reviewer comments) and Draft (your own revision plan). Each has its
// own chat with Claude; the choice is remembered per project.
handle('workspace:set', async (_e, projectId, workspace) => {
  const store = await storeFor(projectId);
  const ws = checkWorkspace(workspace);
  const data = await store.update((d) => { d.workspace = ws; });
  return { state: data, chat: await store.loadChat(ws) };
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

function run(event, requestId, options, onEvent) {
  return new Promise((resolve) => {
    const h = askClaude({
      ...options,
      onEvent: (ev) => {
        if (!event.sender.isDestroyed()) event.sender.send('claude:event', requestId, ev);
        onEvent?.(ev);
        if (ev.type === 'done') { running.delete(requestId); resolve(ev); }
      },
    });
    running.set(requestId, h);
  });
}

handle('claude:stop', (_e, requestId) => { running.get(requestId)?.stop(); return true; });

handle('chat:history', async (_e, projectId, workspace) => (await storeFor(projectId)).loadChat(checkWorkspace(workspace)));

handle('chat:reset', async (_e, projectId, workspace) => {
  const store = await storeFor(projectId);
  await store.updateChat((c) => { c.sessionId = null; c.messages = []; }, checkWorkspace(workspace));
  return true;
});

handle('chat:send', async (event, { projectId, requestId, workspace, mode, prompt, display, contextLabel, model }) => {
  const ws = checkWorkspace(workspace);
  if (!MODES[mode]) throw new Error(`Unknown mode: ${mode}`);
  if (mode === 'write' && ws !== 'draft') throw new Error('Write mode is only available in Draft.');
  if (model && !/^[\w.[\]-]+$/.test(model)) throw new Error('Invalid model name');
  const store = await storeFor(projectId);
  const chat = await store.loadChat(ws);
  const rules = ws === 'draft' ? `${modeRules(mode)}\n\n${TASK_BLOCK_RULES}` : modeRules(mode);
  const fullPrompt = `${rules}\n\n${prompt}`;
  const done = await run(event, requestId, {
    cwd: store.snapshotDir,
    prompt: fullPrompt,
    sessionId: chat.sessionId,
    model: model || undefined,
    systemPrompt: SYSTEM_PROMPTS[ws],
    addDirs: [store.reviewsDir],
  });
  const at = new Date().toISOString();
  await store.updateChat((c) => {
    if (done.sessionId) c.sessionId = done.sessionId;
    c.messages.push({ id: newId(), role: 'user', text: display, contextLabel: contextLabel || null, mode, at });
    if (done.text) c.messages.push({ id: requestId, role: 'assistant', text: done.text, mode, at, edits: {} });
  }, ws);
  return { ok: true, stopped: !!done.stopped };
});

// Remember what happened to each proposed edit (applied, skipped, undone...), so the chat
// shows it again after a restart and nothing is applied twice.
handle('chat:editState', async (_e, projectId, messageId, index, editState, workspace) => {
  const store = await storeFor(projectId);
  await store.updateChat((c) => {
    const m = c.messages.find((x) => x.id === messageId);
    if (m) { m.edits = m.edits || {}; m.edits[index] = editState; }
  }, checkWorkspace(workspace));
  return true;
});

// Draft: remember which tasks Claude proposed in a message were added to the plan.
handle('chat:taskState', async (_e, projectId, messageId, index, taskState) => {
  const store = await storeFor(projectId);
  await store.updateChat((c) => {
    const m = c.messages.find((x) => x.id === messageId);
    if (m) { m.tasks = m.tasks || {}; m.tasks[index] = taskState; }
  }, 'draft');
  return true;
});

// ---------- Reviewer comments ----------

handle('reviews:pickFiles', async (_e, list = 'comments') => {
  const notes = list === 'tasks';
  const res = await dialog.showOpenDialog(win, {
    title: notes ? 'Choose revision notes' : 'Choose reviewer reports',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: notes ? 'Notes' : 'Reviewer reports', extensions: ['pdf', 'txt', 'md', 'tex', 'eml', 'docx'] }],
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

// Revision tasks are numbered T1, T2… and keep their numbers when others are deleted.
const nextTaskId = (tasks) => `T${tasks.reduce((n, t) => Math.max(n, Number(/^T(\d+)$/.exec(t.id)?.[1] || 0)), 0) + 1}`;

const newTask = (tasks, t) => ({
  id: nextTaskId(tasks),
  reviewer: '',
  text: String(t.text || ''),
  summary: String(t.summary || ''),
  kind: t.kind || 'other',
  location: t.location ?? (t.file ? { file: String(t.file).replace(/^\.?\//, ''), quote: String(t.quote || ''), section: String(t.section || '') } : (t.section ? { file: '', quote: '', section: String(t.section) } : null)),
  // Who the task came from: 'claude' (Claude suggested it), 'notes' (from the author's notes,
  // via Claude) or 'author' (added as typed). Lets the author remove Claude's suggestions at once.
  source: ['claude', 'notes', 'author'].includes(t.source) ? t.source : 'author',
  status: 'open',
  response: '',
  changes: [],
  added: new Date().toISOString(),
});

// Draft mode: Claude turns the author's notes into tasks, or reads the paper and proposes them.
handle('tasks:plan', async (event, { projectId, requestId, text, filePaths = [], model }) => {
  const store = await storeFor(projectId);
  const copied = [];
  for (const f of filePaths) {
    const target = path.join(store.reviewsDir, path.basename(f));
    await fs.copyFile(f, target);
    copied.push(target);
  }
  const done = await run(event, requestId, {
    cwd: store.snapshotDir,
    prompt: planPrompt({ notes: text, sourceFiles: copied }),
    model: model || undefined,
    jsonSchema: TASKS_SCHEMA,
    addDirs: [store.reviewsDir],
  });
  if (done.stopped) return { ok: false, stopped: true };
  const parsed = done.structured?.tasks;
  if (!Array.isArray(parsed)) throw new Error('Claude did not return a list of tasks. Try again.');
  const data = await store.update(async (d) => {
    const tasks = listOf(d, 'tasks');
    const source = text?.trim() || copied.length ? 'notes' : 'claude';
    for (const t of parsed) tasks.push(newTask(tasks, { ...t, source }));
    await placeComments(store, d);
  });
  return { ok: true, state: data, count: parsed.length };
});

handle('comments:add', async (_e, projectId, comment, list = 'comments') => {
  const store = await storeFor(projectId);
  return store.update(async (d) => {
    const items = listOf(d, list);
    if (list === 'tasks') {
      items.push(newTask(items, { ...comment, location: comment.location || null, source: comment.source === 'claude' ? 'claude' : 'author' }));
    } else {
      const n = items.filter((c) => c.id.startsWith('N.')).length + 1;
      items.push({
        id: `N.${n}`, reviewer: String(comment.reviewer || 'Note'), text: String(comment.text || ''), summary: '', kind: comment.kind || 'minor',
        location: comment.location || null, status: 'open', response: '', changes: [], added: new Date().toISOString(),
      });
    }
    await placeComments(store, d);
  });
});

const EDITABLE = ['status', 'response', 'text', 'summary', 'kind', 'location'];
handle('comments:update', async (_e, projectId, id, patch, list = 'comments') => {
  const store = await storeFor(projectId);
  return store.update(async (d) => {
    const c = listOf(d, list).find((x) => x.id === id);
    if (!c) return;
    for (const k of EDITABLE) if (k in patch) c[k] = patch[k];
    if ('location' in patch) await placeComments(store, d);
  });
});

handle('comments:delete', async (_e, projectId, id, list = 'comments') => {
  const store = await storeFor(projectId);
  return store.update((d) => { d[list] = listOf(d, list).filter((c) => c.id !== id); });
});

// Remove several at once: Claude's suggestions, the finished ones, or the whole list.
handle('comments:deleteMany', async (_e, projectId, ids, list = 'comments') => {
  const store = await storeFor(projectId);
  const gone = new Set((Array.isArray(ids) ? ids : []).map(String));
  return store.update((d) => { d[list] = listOf(d, list).filter((c) => !gone.has(c.id)); });
});

handle('comments:logChange', async (_e, projectId, id, change, list = 'comments') => {
  const store = await storeFor(projectId);
  return store.update((d) => {
    const c = listOf(d, list).find((x) => x.id === id);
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

handle('comments:export', async (_e, projectId, list = 'comments') => {
  const store = await storeFor(projectId);
  const data = await store.load();
  const safeName = (data.projectName || 'paper').replace(/[^\w.-]+/g, '-').slice(0, 60);
  if (list === 'tasks') {
    const res = await dialog.showSaveDialog(win, {
      title: 'Save revision log',
      defaultPath: path.join(app.getPath('documents'), `${safeName}-revisions.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (res.canceled || !res.filePath) return null;
    await fs.writeFile(res.filePath, revisionLogMarkdown(data.projectName, listOf(data, 'tasks')));
    shell.showItemInFolder(res.filePath);
    return res.filePath;
  }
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

// ---------- Structure ----------

// The paper's skeleton, from Claude's copy of the project plus the text now in the editor.
// Claude isn't involved here, so this can run every time the text changes.
handle('structure:get', async (_e, projectId, open = {}) => {
  const store = await storeFor(projectId);
  const texts = await readTexFiles(store.snapshotDir, await listFiles(store.snapshotDir));
  for (const [file, text] of Object.entries(open)) if (/\.tex$/i.test(file)) texts.set(file, String(text));
  if (!texts.size) return null;
  const saved = (await store.load()).structure;
  return { ...buildStructure(texts, { topics: cleanTopics(saved?.topics) }), message: saved?.message || '' };
});

// Claude reads the paper once and names its topics and their keywords.
handle('structure:findTopics', async (event, { projectId, requestId, model }) => {
  const store = await storeFor(projectId);
  const current = cleanTopics((await store.load()).structure?.topics);
  let problem = '';
  const done = await run(event, requestId, {
    cwd: store.snapshotDir,
    prompt: topicsPrompt({ current, max: MAX_TOPICS }),
    model: model || undefined,
    jsonSchema: TOPICS_SCHEMA,
  }, (ev) => { if (ev.type === 'error') problem = ev.message; });
  if (done.stopped) return { ok: false, stopped: true };
  const topics = cleanTopics(done.structured?.topics);
  if (!topics.length) throw new Error(problem || 'Claude did not return any topics. Try again.');
  await store.update((d) => { d.structure = { message: String(done.structured.message || '').trim(), topics }; });
  return { ok: true, count: topics.length };
});

handle('structure:setTopics', async (_e, projectId, topics) => {
  const store = await storeFor(projectId);
  await store.update((d) => { d.structure = { message: '', ...d.structure, topics: cleanTopics(topics) }; });
  return true;
});

handle('structure:export', async (_e, projectId, { svg, png }) => {
  const store = await storeFor(projectId);
  const name = ((await store.load()).projectName || 'paper').replace(/[^\w.-]+/g, '-').slice(0, 60);
  const res = await dialog.showSaveDialog(win, {
    title: 'Save structure image',
    defaultPath: path.join(app.getPath('documents'), `${name}-structure.png`),
    filters: [{ name: 'PNG image', extensions: ['png'] }, { name: 'SVG image', extensions: ['svg'] }],
  });
  if (res.canceled || !res.filePath) return null;
  await fs.writeFile(res.filePath, /\.svg$/i.test(res.filePath) ? String(svg) : Buffer.from(String(png), 'base64'));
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
