// The list panel. In Review it holds the reviewer comments: import reports, list comments in
// paper order, jump to where each applies in Overleaf, track status, and write the reply for
// the response letter. In Draft the same panel holds your revision plan: tasks you write or
// Claude suggests, in paper order, with notes and the edits applied for each.
const $ = (id) => document.getElementById(id);
const list = $('comment-list');
const empty = $('comments-empty');
const progress = $('comment-progress');
const form = $('import-form');
const importText = $('import-text');
const importFiles = $('import-files');
const importProgress = $('import-progress');
const clearMenu = $('clear-menu');

// What differs between the two workspaces. Items have the same shape in both.
const WS = {
  review: {
    list: 'comments',
    title: 'Reviewer comments',
    statuses: [['open', 'Open'], ['done', 'Done'], ['wontfix', "Won't change"]],
    kinds: [['major', 'Major'], ['minor', 'Minor'], ['typo', 'Typo'], ['question', 'Question'], ['general', 'General']],
    noun: ['comment', 'comments'],
    closedLabel: "done and won't change",
    progressTitle: "Comments marked done or won't change",
    addTitle: 'Add reviewer reports',
    exportTitle: 'Save a response letter with your replies',
    sortAdded: ['Reviewer', 'In the order the reviewers wrote them'],
    placeholder: 'Paste the reviewer reports here, or choose the files they came in (PDF or text). Claude splits them into separate comments and finds where each one applies in the paper.',
    go: 'Split into comments',
    single: ['Add as one comment', 'Add the text as one comment without asking Claude'],
    needsText: true,
    reply: 'Reply',
    replyPlaceholder: 'Your reply to the reviewer, for the response letter. Saved automatically.',
    draftReply: true,
    ask: 'Ask Claude to address this comment, in the current mode',
    allClosed: 'Every comment is closed. Choose "All" to see them.',
    whole: 'This comment is about the whole paper.',
    working: 'Claude is reading the reports and finding each comment in the paper…',
    added: (n) => `Added ${n} comment${n === 1 ? '' : 's'}.`,
  },
  draft: {
    list: 'tasks',
    title: 'Revision plan',
    statuses: [['open', 'To do'], ['done', 'Done'], ['wontfix', 'Dropped']],
    kinds: [['structure', 'Structure'], ['content', 'Content'], ['clarity', 'Clarity'], ['style', 'Style'], ['figure', 'Figure'], ['other', 'Other']],
    noun: ['task', 'tasks'],
    closedLabel: 'done and dropped',
    suggestions: true,
    progressTitle: 'Tasks done or dropped',
    addTitle: 'Add revision tasks, or ask Claude to suggest a plan',
    exportTitle: 'Save a revision log (Markdown) for yourself or your co-authors',
    sortAdded: ['Added', 'In the order the tasks were added'],
    placeholder: 'Paste your notes on what to revise (or your co-authors\' feedback), and Claude turns them into tasks and finds where each applies.\n\nLeave this empty and press "Plan with Claude" to have Claude read the draft and suggest a revision plan.',
    go: 'Plan with Claude',
    single: ['Add as one task', 'Add the text as one task without asking Claude'],
    needsText: false,
    reply: 'Notes',
    replyPlaceholder: 'Your notes on this task: what you decided, what is left. Saved automatically.',
    draftReply: false,
    ask: 'Work on this task with Claude, in the current mode',
    allClosed: 'Every task is done or dropped. Choose "All" to see them.',
    whole: 'This task is about the whole paper.',
    working: 'Claude is reading the draft and writing the plan…',
    added: (n) => `Added ${n} task${n === 1 ? '' : 's'}.`,
  },
};

let ws = 'review';
const cfg = () => WS[ws];
let comments = [];
let sort = 'paper';
let filter = 'open';
const kindFilter = { review: 'all', draft: 'all' }; // per workspace: show one type only
let focusedId = null;
let pickedFiles = [];
const expanded = new Set(); // ids with their full text shown
const replyOpen = new Set();
const menuOpen = new Set();
const editing = new Set();
let hooks = {};

export function initComments(h) {
  hooks = h;
  try {
    sort = localStorage.getItem('paper-review.sort') || 'paper';
    filter = localStorage.getItem('paper-review.filter') || 'open';
  } catch { /* ignore */ }
  $('comment-filter').value = filter;
  setActive($('comment-sort'), 'sort', sort);

  $('comment-sort').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-sort]');
    if (!b) return;
    sort = b.dataset.sort;
    setActive($('comment-sort'), 'sort', sort);
    try { localStorage.setItem('paper-review.sort', sort); } catch { /* ignore */ }
    render();
  });
  $('comment-filter').addEventListener('change', () => {
    filter = $('comment-filter').value;
    try { localStorage.setItem('paper-review.filter', filter); } catch { /* ignore */ }
    render();
  });
  $('kind-filter').addEventListener('change', () => {
    kindFilter[ws] = $('kind-filter').value;
    render();
  });
  $('btn-clear').addEventListener('click', () => {
    if (!hooks.projectId()) return;
    if (clearMenu.classList.contains('hidden')) openClearMenu(); else closeClearMenu();
  });
  clearMenu.addEventListener('click', onClearClick);

  applyWorkspaceText();
  $('btn-add-comments').addEventListener('click', () => {
    if (!hooks.projectId()) return;
    closeClearMenu();
    form.classList.toggle('hidden');
    if (!form.classList.contains('hidden')) importText.focus();
  });
  $('import-cancel').addEventListener('click', closeImport);
  $('import-pick').addEventListener('click', async () => {
    pickedFiles = await window.paper.pickReviewFiles(cfg().list);
    importFiles.textContent = pickedFiles.map((f) => f.split('/').pop()).join(', ');
  });
  $('import-single').addEventListener('click', async () => {
    const text = importText.value.trim();
    if (!text) return;
    setFromState(await window.paper.addComment(hooks.projectId(), { text, reviewer: 'Note' }, cfg().list));
    closeImport();
  });
  form.addEventListener('submit', (e) => { e.preventDefault(); runImport(); });

  $('btn-export').addEventListener('click', async () => {
    if (hooks.projectId()) await window.paper.exportLetter(hooks.projectId(), cfg().list);
  });

  list.addEventListener('click', onListClick);
  list.addEventListener('change', onListChange);
  list.addEventListener('input', onListInput);
}

// Switch the panel between reviewer comments (Review) and the revision plan (Draft).
export function setWorkspace(next, state) {
  ws = WS[next] ? next : 'review';
  closeImport();
  closeClearMenu();
  for (const s of [expanded, replyOpen, menuOpen, editing]) s.clear();
  focusedId = null;
  applyWorkspaceText();
  if (state) setFromState(state);
  else render();
  hooks.onFocus?.(null);
}

export function workspace() { return ws; }
export function wholePaperNote() { return cfg().whole; }
export function listName() { return cfg().list; }

// Take this workspace's items from the project state the main process sent back.
export function setFromState(state) { setComments(state?.[cfg().list] ?? []); }

function applyWorkspaceText() {
  const c = cfg();
  $('list-title').textContent = c.title;
  progress.title = c.progressTitle;
  $('btn-add-comments').title = c.addTitle;
  $('btn-export').title = c.exportTitle;
  $('btn-clear').title = `Remove ${c.noun[1]} from the list`;
  $('sort-added').textContent = c.sortAdded[0];
  $('sort-added').title = c.sortAdded[1];
  importText.placeholder = c.placeholder;
  $('import-go').textContent = c.go;
  $('import-single').textContent = c.single[0];
  $('import-single').title = c.single[1];
  $('comments-empty').classList.toggle('hidden', ws !== 'review' || comments.length > 0);
  $('tasks-empty').classList.toggle('hidden', ws !== 'draft' || comments.length > 0);
}

function setActive(group, key, value) {
  for (const b of group.querySelectorAll('button')) b.classList.toggle('active', b.dataset[key] === value);
}

function closeImport() {
  form.classList.add('hidden');
  importText.value = '';
  pickedFiles = [];
  importFiles.textContent = '';
  importProgress.replaceChildren();
}

let importing = null;
async function runImport() {
  const projectId = hooks.projectId();
  if (importing) { window.paper.stop(importing); return; }
  const text = importText.value.trim();
  const c = cfg();
  if (c.needsText && !text && !pickedFiles.length) { importText.focus(); return; }
  const startedIn = ws;
  const requestId = `import-${Date.now()}`;
  importing = requestId;
  $('import-go').textContent = 'Stop';
  importProgress.replaceChildren(line('Copying the latest version of the paper…'));
  await hooks.ensureFresh();
  importProgress.append(line(c.working));
  try {
    const call = c.list === 'tasks' ? window.paper.planTasks : window.paper.importComments;
    const res = await call(
      { projectId, requestId, text, filePaths: pickedFiles, model: hooks.model() },
      (ev) => {
        if (ev.type === 'tool') importProgress.append(line(`${ev.name === 'Read' ? 'Reading' : 'Searching'} ${ev.detail || ''}`));
        if (ev.type === 'error') importProgress.append(line(ev.message, 'err'));
        importProgress.scrollTop = importProgress.scrollHeight;
      },
    );
    if (res?.ok && ws === startedIn) {
      setFromState(res.state);
      closeImport();
      hooks.notify?.(c.added(res.count));
    }
  } catch (err) {
    importProgress.append(line(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'err'));
  } finally {
    importing = null;
    $('import-go').textContent = cfg().go;
  }
}

function line(text, cls) {
  const d = document.createElement('div');
  d.textContent = text;
  if (cls) d.className = cls;
  return d;
}

export function setComments(next) {
  comments = next || [];
  if (focusedId && !comments.some((c) => c.id === focusedId)) focus(null);
  render();
  hooks.onListChange?.();
}

export function getComments() { return comments; }
export function focused() { return comments.find((c) => c.id === focusedId) ?? null; }
export function byId(id) { return comments.find((c) => c.id === id) ?? null; }

export function focus(id) {
  focusedId = id;
  for (const el of list.querySelectorAll('.comment')) el.classList.toggle('focused', el.dataset.id === id);
  hooks.onFocus?.(focused());
}

// In paper order: comments with a known place first, in reading order; then the rest in the
// order the reviewers wrote them.
export function ordered(items = comments) {
  if (sort !== 'paper') return [...items];
  const index = new Map(items.map((c, i) => [c.id, i]));
  const pos = (c) => (c.location?.found ? c.location.position : Infinity);
  return [...items].sort((a, b) => pos(a) - pos(b) || index.get(a.id) - index.get(b.id));
}

export const isClosed = (c) => c.status === 'done' || c.status === 'wontfix';

function render() {
  const closed = comments.filter(isClosed).length;
  progress.innerHTML = comments.length
    ? `<span class="bar"><span style="width:${Math.round((closed / comments.length) * 100)}%"></span></span>${closed}/${comments.length}`
    : '';
  const byStatus = comments.filter(matchesStatus);
  renderKindFilter(byStatus);
  const visible = ordered(byStatus.filter(matchesKind));
  empty.classList.toggle('hidden', ws !== 'review' || comments.length > 0);
  $('tasks-empty').classList.toggle('hidden', ws !== 'draft' || comments.length > 0);
  if (!clearMenu.classList.contains('hidden')) renderClearMenu();
  if (comments.length && !visible.length) {
    const kindName = cfg().kinds.find(([k]) => k === kindFilter[ws])?.[1];
    const msg = kindName && byStatus.length
      ? `No ${kindName.toLowerCase()} ${cfg().noun[1]} here. Choose "All types" to see the rest.`
      : filter === 'open' ? cfg().allClosed : 'Nothing here yet.';
    list.replaceChildren(line(msg, 'empty muted'));
    return;
  }
  list.replaceChildren(...visible.map(card));
}

const matchesStatus = (c) => (filter === 'all' ? true : filter === 'open' ? !isClosed(c) : isClosed(c));
const matchesKind = (c) => kindFilter[ws] === 'all' || (c.kind || 'other') === kindFilter[ws];

// The type dropdown: every type this workspace uses, with how many of each the status
// filter shows, plus any other type an item happens to have.
function renderKindFilter(items) {
  const sel = $('kind-filter');
  const counts = new Map();
  for (const c of items) counts.set(c.kind || 'other', (counts.get(c.kind || 'other') || 0) + 1);
  const kinds = [...cfg().kinds];
  for (const k of new Set(comments.map((c) => c.kind || 'other'))) {
    if (!kinds.some(([v]) => v === k)) kinds.push([k, k[0].toUpperCase() + k.slice(1)]);
  }
  if (kindFilter[ws] !== 'all' && !kinds.some(([v]) => v === kindFilter[ws])) kindFilter[ws] = 'all';
  sel.replaceChildren(
    new Option(`All types (${items.length})`, 'all'),
    ...kinds.map(([v, label]) => new Option(`${label} (${counts.get(v) || 0})`, v)),
  );
  sel.value = kindFilter[ws];
  sel.classList.toggle('active-filter', kindFilter[ws] !== 'all');
}

// ---------- Removing items ----------

let clearConfirm = null; // the option clicked once, waiting for the second click

// What the Clear menu can remove, given the current list and filters.
function clearOptions() {
  const c = cfg();
  const [one, many] = c.noun;
  const n = (k) => `${k} ${k === 1 ? one : many}`;
  const opts = [];
  if (c.suggestions) {
    const ids = comments.filter((x) => x.source === 'claude').map((x) => x.id);
    opts.push({ key: 'claude', label: `Remove Claude's suggestions (${n(ids.length)})`, title: 'Tasks Claude suggested by reading the paper. Tasks from your own notes, or that you typed, stay.', ids });
  }
  const closed = comments.filter(isClosed).map((x) => x.id);
  opts.push({ key: 'closed', label: `Remove ${c.closedLabel} (${n(closed.length)})`, ids: closed });
  const shown = comments.filter((x) => matchesStatus(x) && matchesKind(x)).map((x) => x.id);
  if (shown.length && shown.length < comments.length) {
    opts.push({ key: 'shown', label: `Remove the ${n(shown.length)} shown`, title: 'Everything the filters above show now', ids: shown });
  }
  opts.push({ key: 'all', label: `Remove all ${many} (${comments.length})`, ids: comments.map((x) => x.id) });
  return opts;
}

function renderClearMenu() {
  const opts = clearOptions();
  const buttons = opts.map((o) => {
    const b = el('button', `link${clearConfirm === o.key ? ' confirm' : ''}`, clearConfirm === o.key ? `Click again: ${o.label.charAt(0).toLowerCase()}${o.label.slice(1)}` : o.label);
    b.type = 'button';
    b.dataset.clear = o.key;
    b.disabled = !o.ids.length;
    if (o.title) b.title = o.title;
    return b;
  });
  const foot = el('div', 'row');
  const cancel = el('button', 'ghost small', 'Cancel');
  cancel.type = 'button';
  cancel.dataset.clear = 'cancel';
  foot.append(el('span', 'muted small-text', "Replies, notes and the edits logged for removed items are removed too. Nothing in the paper changes."), cancel);
  clearMenu.replaceChildren(...buttons, foot);
}

function openClearMenu() {
  closeImport();
  clearConfirm = null;
  clearMenu.classList.remove('hidden');
  renderClearMenu();
}

function closeClearMenu() {
  clearConfirm = null;
  clearMenu.classList.add('hidden');
  clearMenu.replaceChildren();
}

async function onClearClick(e) {
  const b = e.target.closest('button[data-clear]');
  if (!b) return;
  const key = b.dataset.clear;
  if (key === 'cancel') { closeClearMenu(); return; }
  const opt = clearOptions().find((o) => o.key === key);
  if (!opt?.ids.length) return;
  // Two clicks, without a blocking dialog.
  if (clearConfirm !== key) { clearConfirm = key; renderClearMenu(); return; }
  closeClearMenu();
  setFromState(await window.paper.deleteComments(hooks.projectId(), opt.ids, cfg().list));
  hooks.notify?.(`Removed ${opt.ids.length} ${opt.ids.length === 1 ? cfg().noun[0] : cfg().noun[1]}.`);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function card(c) {
  const root = el('div', `comment kind-${c.kind}${isClosed(c) ? ' closed' : ''}${c.id === focusedId ? ' focused' : ''}`);
  root.dataset.id = c.id;

  const head = el('div', 'c-head');
  const cid = el('span', 'cid', c.id);
  if (c.source === 'claude') cid.title = 'Suggested by Claude';
  head.append(cid, el('span', 'kind', c.kind || ''));
  const summary = el('span', 'c-summary', c.summary || firstLine(c.text) || '(empty)');
  summary.title = c.reviewer || '';
  head.append(summary);
  const status = el('select', 'c-status small-select');
  status.dataset.field = 'status';
  for (const [v, label] of cfg().statuses) status.append(new Option(label, v, false, c.status === v));
  head.append(status);
  root.append(head);

  if (editing.has(c.id)) {
    const box = el('div', 'c-edit');
    const ta = el('textarea');
    ta.value = c.text;
    ta.dataset.field = 'edit-text';
    const row = el('div', 'row');
    const save = el('button', 'small', 'Save');
    save.dataset.action = 'save-text';
    const cancel = el('button', 'ghost small', 'Cancel');
    cancel.dataset.action = 'cancel-edit';
    row.append(save, cancel);
    box.append(ta, row);
    root.append(box);
  } else {
    const text = el('div', `c-text${expanded.has(c.id) ? '' : ' clamped'}`, c.text);
    text.dataset.action = 'toggle-text';
    text.title = expanded.has(c.id) ? '' : 'Click to show all';
    root.append(text);
  }

  const loc = el('div', 'c-loc');
  if (c.location?.file && c.location.quote) {
    const a = el('a', null, `${c.location.file}${c.location.section ? ` · ${c.location.section}` : ''} · “${truncate(c.location.quote, 60)}”`);
    a.dataset.action = 'reveal';
    a.title = 'Show this passage in Overleaf';
    loc.append('📍', a);
    if (c.location.found === false) loc.append(el('span', 'warn', '(text has changed)'));
  } else {
    loc.append(el('span', null, c.location?.section ? `📍 ${c.location.section}` : 'Whole paper'));
  }
  root.append(loc);

  const actions = el('div', 'c-actions');
  const address = el('button', 'link', 'Ask Claude');
  address.dataset.action = 'address';
  address.title = cfg().ask;
  const reply = el('button', 'link', cfg().reply);
  reply.dataset.action = 'toggle-reply';
  if (c.response?.trim()) reply.append(el('span', 'badge', '✓'));
  const changes = (c.changes || []).length;
  actions.append(address, reply);
  if (changes) actions.append(el('span', 'muted small-text', `${changes} edit${changes === 1 ? '' : 's'} applied`));
  const remove = el('button', 'link', 'Remove');
  remove.dataset.action = 'delete';
  remove.title = `Remove this ${cfg().noun[0]} from the list`;
  remove.style.marginLeft = 'auto';
  actions.append(remove);
  const more = el('button', 'link', '⋯');
  more.dataset.action = 'toggle-menu';
  more.title = 'More';
  actions.append(more);
  root.append(actions);

  if (menuOpen.has(c.id)) {
    const menu = el('div', 'c-menu');
    for (const [action, label, title] of [
      ['set-location', 'Use Overleaf selection as location', 'Select the passage in Overleaf first'],
      ['edit-text', 'Edit text', ''],
    ]) {
      const b = el('button', 'link', label);
      b.dataset.action = action;
      if (title) b.title = title;
      menu.append(b);
    }
    root.append(menu);
  }

  if (replyOpen.has(c.id)) {
    const box = el('div', 'c-reply');
    const ta = el('textarea');
    ta.dataset.field = 'response';
    ta.placeholder = cfg().replyPlaceholder;
    ta.value = c.response || '';
    const row = el('div', 'row');
    if (cfg().draftReply) {
      const draft = el('button', 'ghost small', c.response?.trim() ? 'Improve with Claude' : 'Draft with Claude');
      draft.dataset.action = 'draft';
      draft.title = 'Claude writes a reply based on this comment and the edits applied for it';
      row.append(draft);
    }
    row.append(el('span', 'muted small-text saved'));
    box.append(ta, row);
    root.append(box);
  }
  return root;
}

const firstLine = (s) => truncate(s.split('\n')[0], 80);
const truncate = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

async function update(id, patch) {
  const data = await window.paper.updateComment(hooks.projectId(), id, patch, cfg().list);
  comments = data[cfg().list] ?? [];
  return data;
}

async function onListClick(e) {
  const cardEl = e.target.closest('.comment');
  if (!cardEl) return;
  const c = byId(cardEl.dataset.id);
  if (!c) return;
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (e.target.closest('select, textarea')) return;
  if (c.id !== focusedId) focus(c.id);
  if (!action) return;

  if (action === 'toggle-text') { expanded.has(c.id) ? expanded.delete(c.id) : expanded.add(c.id); render(); }
  if (action === 'reveal') hooks.reveal(c);
  if (action === 'address') hooks.address(c);
  if (action === 'toggle-reply') { replyOpen.has(c.id) ? replyOpen.delete(c.id) : replyOpen.add(c.id); render(); list.querySelector(`.comment[data-id="${CSS.escape(c.id)}"] textarea`)?.focus(); }
  if (action === 'toggle-menu') { menuOpen.has(c.id) ? menuOpen.delete(c.id) : menuOpen.add(c.id); render(); }
  if (action === 'edit-text') { editing.add(c.id); menuOpen.delete(c.id); render(); }
  if (action === 'cancel-edit') { editing.delete(c.id); render(); }
  if (action === 'save-text') {
    const ta = cardEl.querySelector('textarea[data-field="edit-text"]');
    editing.delete(c.id);
    await update(c.id, { text: ta.value });
    render();
  }
  if (action === 'delete') {
    // Two clicks to delete, without a blocking dialog.
    const b = e.target.closest('button');
    if (b.dataset.confirm) {
      setFromState(await window.paper.deleteComment(hooks.projectId(), c.id, cfg().list));
    } else {
      b.dataset.confirm = '1';
      b.textContent = 'Click again to remove';
    }
  }
  if (action === 'set-location') {
    const loc = await hooks.selectionLocation();
    if (!loc) { hooks.notify?.('Select the passage in Overleaf first.'); return; }
    menuOpen.delete(c.id);
    await update(c.id, { location: loc });
    render();
  }
  if (action === 'draft') draftReply(c, cardEl);
}

async function onListChange(e) {
  const field = e.target.dataset.field;
  const id = e.target.closest('.comment')?.dataset.id;
  if (field === 'status' && id) {
    await update(id, { status: e.target.value });
    render();
  }
}

const saveTimers = new Map();
function onListInput(e) {
  if (e.target.dataset.field !== 'response') return;
  const cardEl = e.target.closest('.comment');
  const id = cardEl.dataset.id;
  const saved = cardEl.querySelector('.saved');
  saved.textContent = 'Editing…';
  clearTimeout(saveTimers.get(id));
  saveTimers.set(id, setTimeout(async () => {
    await update(id, { response: e.target.value });
    saved.textContent = 'Saved';
  }, 600));
}

async function draftReply(c, cardEl) {
  if (!cfg().draftReply) return;
  const ta = cardEl.querySelector('textarea[data-field="response"]');
  const btn = cardEl.querySelector('[data-action="draft"]');
  const saved = cardEl.querySelector('.saved');
  // Save anything typed but not yet saved, so Claude improves the latest version.
  clearTimeout(saveTimers.get(c.id));
  await update(c.id, { response: ta.value });
  const requestId = `draft-${Date.now()}`;
  btn.disabled = true;
  saved.textContent = 'Claude is writing…';
  await hooks.ensureFresh();
  let text = '';
  ta.value = '';
  try {
    const res = await window.paper.draftResponse({ projectId: hooks.projectId(), requestId, id: c.id, model: hooks.model() }, (ev) => {
      if (ev.type === 'text') { text += ev.text; ta.value = text; }
      if (ev.type === 'error') saved.textContent = ev.message;
    });
    if (res?.text) {
      ta.value = res.text;
      await update(c.id, { response: res.text });
      saved.textContent = 'Saved — edit as you like';
    }
  } catch (err) {
    saved.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
}

export function rerender() { render(); }
