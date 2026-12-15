// Main wiring: follows which Overleaf project is open, keeps Claude's copy of it fresh, and
// connects the list panel and the chat to the editor. The Review / Draft switch decides
// whether the list holds reviewer comments or your own revision plan, and which chat is shown.
import { Overleaf, explain } from './overleaf.js';
import { initLayout } from './layout.js';
import * as comments from './comments.js';
import * as chat from './chat.js';
import * as structure from './structure.js';

const $ = (id) => document.getElementById(id);
const FRESH_MS = 45_000; // re-download the project before a Claude call if the copy is older

const state = {
  config: null,
  projectId: null,
  projectName: '',
  workspace: 'review',
  lastSync: 0,
  syncing: null,
  status: null,
};

const overleaf = new Overleaf($('overleaf'), {
  onProjectChange: (id) => setProject(id),
  onLoadError: (msg) => showOverlay(msg),
});

async function main() {
  initLayout();
  state.config = await window.paper.config();
  wireTopBar();
  comments.initComments({
    projectId: () => state.projectId,
    model: () => chat.getModel(),
    ensureFresh,
    reveal: revealComment,
    address: (c) => { comments.focus(c.id); chat.addressComment(c); },
    selectionLocation,
    onFocus: () => pushContext(),
    onListChange: () => chat.refreshTasks(),
    notify,
  });
  chat.initChat({
    projectId: () => state.projectId,
    buildContext,
    ensureFresh,
    applyEdit,
    undoEdit,
    reveal,
    section: async () => {
      const s = await overleaf.section();
      return s.ok ? s : { ok: false, message: explain(s) };
    },
    openComments: () => comments.ordered(comments.getComments().filter((c) => !comments.isClosed(c))),
    planItems: () => (comments.listName() === 'tasks' ? comments.ordered(comments.getComments()) : []),
    taskExists: (id) => comments.listName() === 'tasks' && !!comments.byId(id),
    addTask,
    unfocusComment: () => comments.focus(null),
    notify,
  });
  structure.initStructure({
    projectId: () => state.projectId,
    projectName: () => state.projectName,
    model: () => chat.getModel(),
    ensureFresh,
    getDoc: () => overleaf.getDoc(),
    reveal,
    notify,
  });
  showWorkspace('review');
  window.paper.onShortcut(onShortcut);
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && ['j', 'k'].includes(e.key.toLowerCase())) {
      e.preventDefault();
      onShortcut(e.key.toLowerCase() === 'j' ? 'polish-selection' : 'focus-chat');
    }
  });
  overleaf.open(state.config.overleafUrl);
  setInterval(poll, 1200);
}

function onShortcut(name) {
  if (name === 'focus-chat') chat.focusInput();
  if (name === 'polish-selection') {
    if (!state.status?.selection) { notify('Select some text in Overleaf first.'); return; }
    chat.send({ question: 'Polish the selected passage.', forceMode: 'polish' });
  }
}

// ---------- Top bar ----------

function wireTopBar() {
  $('nav-back').addEventListener('click', () => overleaf.back());
  $('nav-home').addEventListener('click', () => { hideOverlay(); overleaf.home(); });
  $('nav-reload').addEventListener('click', () => { hideOverlay(); overleaf.reload(); });
  $('btn-sync').addEventListener('click', () => sync({ force: true }));
  $('workspace-select').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-ws]');
    if (b) switchWorkspace(b.dataset.ws);
  });
  $('btn-settings').addEventListener('click', () => {
    $('settings').classList.toggle('hidden');
    $('overleaf-url').value = state.config.overleafUrl;
  });
  $('settings-save').addEventListener('click', async () => {
    try {
      state.config = await window.paper.setConfig({ overleafUrl: $('overleaf-url').value.trim() });
      $('settings').classList.add('hidden');
      overleaf.open(state.config.overleafUrl);
    } catch (err) {
      notify(cleanError(err));
    }
  });
  $('settings-data').addEventListener('click', () => window.paper.openDataFolder(state.projectId));
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#settings, #btn-settings')) $('settings').classList.add('hidden');
  });
  setInterval(showSyncAge, 10_000);
}

function showOverlay(msg) {
  $('overleaf-error').textContent = msg;
  $('overleaf-error').classList.remove('hidden');
}
function hideOverlay() { $('overleaf-error').classList.add('hidden'); }

let toastTimer;
function notify(text) {
  const el = $('sync-status');
  el.textContent = text;
  el.style.color = 'var(--accent)';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.color = ''; showSyncAge(); }, 5000);
}

function showSyncAge() {
  if (toastTimer && $('sync-status').style.color) return;
  if (!state.projectId) { $('sync-status').textContent = ''; return; }
  if (state.syncing) { $('sync-status').textContent = 'Syncing…'; return; }
  if (!state.lastSync) { $('sync-status').textContent = 'Not synced yet'; return; }
  const s = Math.round((Date.now() - state.lastSync) / 1000);
  $('sync-status').textContent = `Synced ${s < 60 ? 'just now' : `${Math.round(s / 60)} min ago`}`;
}

// ---------- Review / Draft ----------

// Put the switch, the list panel's labels and the chat's modes in step with a workspace.
function showWorkspace(ws, projectState) {
  state.workspace = ws === 'draft' ? 'draft' : 'review';
  document.body.classList.toggle('ws-draft', state.workspace === 'draft');
  for (const b of $('workspace-select').querySelectorAll('button')) b.classList.toggle('active', b.dataset.ws === state.workspace);
  chat.setWorkspace(state.workspace);
  comments.setWorkspace(state.workspace, projectState);
}

async function switchWorkspace(ws) {
  if (ws === state.workspace) return;
  if (chat.isBusy()) { notify('Wait for Claude to finish, or press Stop, before switching.'); return; }
  const id = state.projectId;
  if (!id) { showWorkspace(ws); await chat.load(null); return; }
  const res = await window.paper.setWorkspace(id, ws);
  if (state.projectId !== id) return;
  showWorkspace(ws, res.state);
  await chat.load(id);
  notify(ws === 'draft' ? 'Draft mode: your revision plan and a separate chat.' : 'Review mode: reviewer comments and the response letter.');
}

// ---------- Project ----------

async function setProject(id) {
  state.projectId = id;
  state.lastSync = 0;
  state.status = null;
  structure.setProject();
  hideOverlay();
  $('btn-sync').disabled = !id;
  $('project-name').classList.toggle('active', !!id);
  if (!id) {
    $('project-name').textContent = 'Open a project in Overleaf';
    document.title = 'Paper Review';
    comments.setComments([]);
    await chat.load(null);
    showSyncAge();
    return;
  }
  const res = await window.paper.loadProject(id, { origin: state.config.overleafUrl });
  if (state.projectId !== id) return;
  state.lastSync = res.state.lastSync ? Date.parse(res.state.lastSync) : 0;
  setProjectName(res.state.projectName);
  showWorkspace(res.state.workspace, res.state);
  await chat.load(id);
  // Fetch a fresh copy once the page has loaded.
  setTimeout(() => { if (state.projectId === id) sync({ force: true }); }, 1500);
}

function setProjectName(name) {
  state.projectName = name || state.projectName;
  $('project-name').textContent = state.projectName || 'Overleaf project';
  document.title = state.projectName ? `${state.projectName} · Paper Review` : 'Paper Review';
}

// Keep the context chips in step with Overleaf: open file, selection, project name.
async function poll() {
  if (!state.projectId || document.hidden) return;
  const st = await overleaf.status();
  if (!st || st.ok === false || st.projectId !== state.projectId) return;
  state.status = st;
  structure.tick(st);
  if (st.projectName && st.projectName !== state.projectName) {
    setProjectName(st.projectName);
    window.paper.loadProject(state.projectId, { name: st.projectName });
  }
  pushContext();
}

function pushContext() {
  const st = state.status;
  chat.setContext({ selection: st?.selection ?? null, path: st?.path ?? null, comment: comments.focused() });
}

// ---------- Claude's copy of the paper ----------

async function sync({ force = false } = {}) {
  const id = state.projectId;
  if (!id) return false;
  if (state.syncing) return state.syncing;
  if (!force && Date.now() - state.lastSync < FRESH_MS) return true;
  state.syncing = (async () => {
    showSyncAge();
    const zip = await overleaf.downloadZip(id);
    if (!zip.ok) {
      notify(`Couldn't copy the project: ${explain(zip)}`);
      return false;
    }
    const res = await window.paper.importSnapshot(id, zip.base64);
    if (state.projectId !== id) return false;
    state.lastSync = Date.now();
    comments.setFromState(res.state);
    structure.copied();
    return true;
  })().catch((err) => { notify(`Couldn't copy the project: ${cleanError(err)}`); return false; })
    .finally(() => { state.syncing = null; showSyncAge(); });
  return state.syncing;
}

// Before Claude reads the paper: refresh the copy if it's stale, and always copy in the file
// open in the editor, which may have unsaved-to-server keystrokes from the last second.
async function ensureFresh() {
  await sync();
  await copyOpenFile();
}

async function copyOpenFile() {
  const doc = await overleaf.getDoc();
  if (doc.ok && doc.path && state.projectId) await window.paper.writeSnapshotFile(state.projectId, doc.path, doc.text).catch(() => {});
}

// ---------- Context for Claude ----------

const MAX_SELECTION = 20_000;

async function buildContext({ selection, comment }) {
  const st = await overleaf.status();
  const parts = [];
  const labels = [];
  const path = st?.path;
  if (selection?.text) {
    const text = selection.text.length > MAX_SELECTION ? `${selection.text.slice(0, MAX_SELECTION)}\n[…selection truncated]` : selection.text;
    parts.push(`The author has selected this passage in ${path || 'the file open in Overleaf'} (lines ${selection.fromLine}–${selection.toLine}):\n\n\`\`\`latex\n${text}\n\`\`\``);
    labels.push(`${path ? path.split('/').pop() : 'Overleaf'}: ${selection.fromLine === selection.toLine ? `line ${selection.fromLine}` : `lines ${selection.fromLine}–${selection.toLine}`}`);
  } else if (path && st?.cursorLine) {
    parts.push(`The author has ${path} open in Overleaf, with the cursor on line ${st.cursorLine}.`);
  }
  if (comment && state.workspace === 'draft') {
    const where = comment.location?.file
      ? `It is about ${comment.location.file}${comment.location.section ? ` (${comment.location.section})` : ''}${comment.location.quote ? `, at: "${comment.location.quote}"` : ''}.`
      : 'It is about the paper as a whole.';
    parts.push(`Revision task ${comment.id} (${comment.kind}) from the author's plan:\n> ${comment.text.replace(/\n/g, '\n> ')}\n${where}${comment.response?.trim() ? `\nThe author's notes on it: ${comment.response.trim()}` : ''}\nUse "task: ${comment.id}" in edit blocks that work on it.`);
    labels.push(comment.id);
  } else if (comment) {
    const where = comment.location?.file
      ? `It applies to ${comment.location.file}${comment.location.section ? ` (${comment.location.section})` : ''}${comment.location.quote ? `, at: "${comment.location.quote}"` : ''}.`
      : 'It is about the paper as a whole.';
    parts.push(`Reviewer comment ${comment.id} (${comment.reviewer}, ${comment.kind}):\n> ${comment.text.replace(/\n/g, '\n> ')}\n${where}\nUse "comment: ${comment.id}" in edit blocks that address it.`);
    labels.push(comment.id);
  }
  if (st?.readOnly) parts.push('Note: the author has view-only access to this project, so edits cannot be applied.');
  return { prompt: parts.join('\n\n'), label: labels.join(' · ') };
}

async function selectionLocation() {
  const st = await overleaf.status();
  if (!st?.selection?.text || !st.path) return null;
  return { file: st.path, quote: st.selection.text.slice(0, 300), section: '' };
}

// ---------- Acting in Overleaf ----------

async function reveal(file, quote, line) {
  const r = await overleaf.reveal(file, quote, line);
  return r.ok ? r : { ok: false, message: explain(r) };
}

async function revealComment(c) {
  if (!c.location?.file) { notify(comments.wholePaperNote()); return; }
  const r = await reveal(c.location.file, c.location.quote);
  if (!r.ok) notify(r.message);
}

// Apply an edit through Overleaf's editor, then update Claude's copy and the comment's log.
async function applyEdit(edit, key) {
  const r = await overleaf.replace(edit.file, edit.find, edit.replace);
  if (!r.ok) return { ok: false, message: explain(r) };
  const path = r.path || edit.file;
  await window.paper.writeSnapshotFile(state.projectId, path, r.text).catch(() => {});
  structure.fileChanged(path, r.text);
  if (edit.comment && comments.byId(edit.comment)) {
    const data = await window.paper.logChange(state.projectId, edit.comment, { key, file: path, why: edit.why, before: r.before, after: edit.replace }, comments.listName());
    comments.setFromState(data);
  }
  return { ok: true, path, before: r.before };
}

// Add a task Claude proposed in the chat to the revision plan (Draft only).
async function addTask(task) {
  if (!state.projectId || comments.listName() !== 'tasks') return { ok: false, message: 'Switch to Draft to add tasks to the plan.' };
  const before = new Set(comments.getComments().map((c) => c.id));
  try {
    const data = await window.paper.addComment(state.projectId, {
      text: task.text,
      summary: task.summary,
      kind: task.kind,
      location: task.file ? { file: task.file, quote: task.quote, section: task.section } : (task.section ? { file: '', quote: '', section: task.section } : null),
      source: 'claude',
    }, 'tasks');
    const added = (data.tasks || []).find((t) => !before.has(t.id));
    comments.setFromState(data);
    return added ? { ok: true, id: added.id } : { ok: false, message: "Couldn't add the task." };
  } catch (err) {
    return { ok: false, message: cleanError(err) };
  }
}

async function undoEdit(applied, key) {
  const r = await overleaf.replace(applied.file, applied.after, applied.before);
  if (!r.ok) return { ok: false, message: explain(r) };
  await window.paper.writeSnapshotFile(state.projectId, r.path || applied.file, r.text).catch(() => {});
  structure.fileChanged(r.path || applied.file, r.text);
  const owner = comments.getComments().find((c) => (c.changes || []).some((x) => x.key === key));
  if (owner) comments.setFromState(await window.paper.logChange(state.projectId, owner.id, { key, undo: true }, comments.listName()));
  return { ok: true };
}

const cleanError = (err) => String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

main();
