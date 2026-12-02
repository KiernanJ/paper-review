// Reviewer comments panel: import reports, list comments in paper order, jump to where each
// applies in Overleaf, track status, and write the reply for the response letter.
const $ = (id) => document.getElementById(id);
const list = $('comment-list');
const empty = $('comments-empty');
const progress = $('comment-progress');
const form = $('import-form');
const importText = $('import-text');
const importFiles = $('import-files');
const importProgress = $('import-progress');

const KIND_LABEL = { major: 'major', minor: 'minor', typo: 'typo', question: 'question', general: 'general' };
const STATUS = [['open', 'Open'], ['done', 'Done'], ['wontfix', "Won't change"]];

let comments = [];
let sort = 'paper';
let filter = 'open';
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

  $('btn-add-comments').addEventListener('click', () => {
    if (!hooks.projectId()) return;
    form.classList.toggle('hidden');
    if (!form.classList.contains('hidden')) importText.focus();
  });
  $('import-cancel').addEventListener('click', closeImport);
  $('import-pick').addEventListener('click', async () => {
    pickedFiles = await window.paper.pickReviewFiles();
    importFiles.textContent = pickedFiles.map((f) => f.split('/').pop()).join(', ');
  });
  $('import-single').addEventListener('click', async () => {
    const text = importText.value.trim();
    if (!text) return;
    setComments((await window.paper.addComment(hooks.projectId(), { text, reviewer: 'Note' })).comments);
    closeImport();
  });
  form.addEventListener('submit', (e) => { e.preventDefault(); runImport(); });

  $('btn-export').addEventListener('click', async () => {
    if (hooks.projectId()) await window.paper.exportLetter(hooks.projectId());
  });

  list.addEventListener('click', onListClick);
  list.addEventListener('change', onListChange);
  list.addEventListener('input', onListInput);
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
  if (!text && !pickedFiles.length) { importText.focus(); return; }
  const requestId = `import-${Date.now()}`;
  importing = requestId;
  $('import-go').textContent = 'Stop';
  importProgress.replaceChildren(line('Copying the latest version of the paper…'));
  await hooks.ensureFresh();
  importProgress.append(line('Claude is reading the reports and finding each comment in the paper…'));
  try {
    const res = await window.paper.importComments(
      { projectId, requestId, text, filePaths: pickedFiles, model: hooks.model() },
      (ev) => {
        if (ev.type === 'tool') importProgress.append(line(`${ev.name === 'Read' ? 'Reading' : 'Searching'} ${ev.detail || ''}`));
        if (ev.type === 'error') importProgress.append(line(ev.message, 'err'));
        importProgress.scrollTop = importProgress.scrollHeight;
      },
    );
    if (res?.ok) {
      setComments(res.state.comments);
      closeImport();
      hooks.notify?.(`Added ${res.count} comment${res.count === 1 ? '' : 's'}.`);
    }
  } catch (err) {
    importProgress.append(line(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'err'));
  } finally {
    importing = null;
    $('import-go').textContent = 'Split into comments';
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
  const visible = ordered(comments.filter((c) => (filter === 'all' ? true : filter === 'open' ? !isClosed(c) : isClosed(c))));
  empty.classList.toggle('hidden', comments.length > 0);
  if (comments.length && !visible.length) {
    list.replaceChildren(line(filter === 'open' ? 'Every comment is closed. Choose "All" to see them.' : 'Nothing here yet.', 'empty muted'));
    return;
  }
  list.replaceChildren(...visible.map(card));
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
  head.append(el('span', 'cid', c.id), el('span', 'kind', KIND_LABEL[c.kind] || c.kind));
  const summary = el('span', 'c-summary', c.summary || firstLine(c.text));
  summary.title = c.reviewer;
  head.append(summary);
  const status = el('select', 'c-status small-select');
  status.dataset.field = 'status';
  for (const [v, label] of STATUS) status.append(new Option(label, v, false, c.status === v));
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
  address.title = 'Ask Claude to address this comment, in the current mode';
  const reply = el('button', 'link', 'Reply');
  reply.dataset.action = 'toggle-reply';
  if (c.response?.trim()) reply.append(el('span', 'badge', '✓'));
  const changes = (c.changes || []).length;
  actions.append(address, reply);
  if (changes) actions.append(el('span', 'muted small-text', `${changes} edit${changes === 1 ? '' : 's'} applied`));
  const more = el('button', 'link', '⋯');
  more.dataset.action = 'toggle-menu';
  more.title = 'More';
  more.style.marginLeft = 'auto';
  actions.append(more);
  root.append(actions);

  if (menuOpen.has(c.id)) {
    const menu = el('div', 'c-menu');
    for (const [action, label, title] of [
      ['set-location', 'Use Overleaf selection as location', 'Select the passage in Overleaf first'],
      ['edit-text', 'Edit text', ''],
      ['delete', 'Delete', ''],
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
    ta.placeholder = 'Your reply to the reviewer, for the response letter. Saved automatically.';
    ta.value = c.response || '';
    const row = el('div', 'row');
    const draft = el('button', 'ghost small', c.response?.trim() ? 'Improve with Claude' : 'Draft with Claude');
    draft.dataset.action = 'draft';
    draft.title = 'Claude writes a reply based on this comment and the edits applied for it';
    row.append(draft, el('span', 'muted small-text saved'));
    box.append(ta, row);
    root.append(box);
  }
  return root;
}

const firstLine = (s) => truncate(s.split('\n')[0], 80);
const truncate = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

async function update(id, patch) {
  const data = await window.paper.updateComment(hooks.projectId(), id, patch);
  comments = data.comments;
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
      setComments((await window.paper.deleteComment(hooks.projectId(), c.id)).comments);
    } else {
      b.dataset.confirm = '1';
      b.textContent = 'Click again to delete';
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
