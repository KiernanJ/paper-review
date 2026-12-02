// Claude chat with three modes. The mode a message was sent in decides what its edit blocks
// can do, whatever mode is selected later:
//   Polish     small fixes, applied in Overleaf at once (each can be undone); bigger edits refused
//   Recommend  suggestions in paper order; there is no apply button
//   Guided     numbered steps; each is applied only when you approve it, one at a time
import { splitMessage, wordDiff, checkPolish } from '/lib/edits.js';

const $ = (id) => document.getElementById(id);
const messagesEl = $('messages');
const form = $('chat-form');
const input = $('chat-input');
const sendBtn = $('chat-send');
const modelSelect = $('model-select');
const modeSelect = $('mode-select');
const modeHelp = $('mode-help');
const quick = $('quick-actions');
const chipSel = $('chip-selection');
const chipComment = $('chip-comment');

export const MODE_HELP = {
  polish: 'Grammar, spelling and other small slips only, applied in Overleaf straight away; undo any fix with one click. Edits that touch math, citations, references or numbers, or rewrite more than a few words, are refused.',
  recommend: 'Suggestions in the order they occur in the paper. Nothing is changed: you make the edits in Overleaf yourself.',
  guided: 'Claude plans the change as numbered steps. Each step is applied in Overleaf only when you approve it, one at a time, in order.',
};
const MODE_NAME = { polish: 'Polish', recommend: 'Recommend', guided: 'Guided' };

let mode = 'recommend';
let busy = null; // requestId of the running message
let messages = []; // { id, role, text, mode, edits, contextLabel }
let notes = []; // what the author did with Claude's edits since the last message
let context = { selection: null, path: null, comment: null };
let attachSelection = true;
let lastSelectionKey = '';
let hooks = {};

export function initChat(h) {
  hooks = h;
  try {
    modelSelect.value = localStorage.getItem('paper-review.model') || '';
    mode = localStorage.getItem('paper-review.mode') || 'recommend';
  } catch { /* ignore */ }
  setMode(mode);
  modelSelect.addEventListener('change', () => {
    try { localStorage.setItem('paper-review.model', modelSelect.value); } catch { /* ignore */ }
  });
  modeSelect.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (b) setMode(b.dataset.mode);
  });
  $('btn-new-chat').addEventListener('click', newChat);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) { window.paper.stop(busy); return; }
    const question = input.value.trim();
    if (!question) return;
    input.value = '';
    autosize();
    send({ question });
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  input.addEventListener('input', autosize);
  chipSel.querySelector('button').addEventListener('click', () => {
    attachSelection = !attachSelection;
    renderChips();
  });
  chipComment.querySelector('button').addEventListener('click', () => hooks.unfocusComment());
  quick.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-quick]');
    if (b) quickAction(b.dataset.quick);
  });
  messagesEl.addEventListener('click', onCardClick);
  messagesEl.addEventListener('change', onCardChange);
}

export function getModel() { return modelSelect.value || undefined; }
export function getMode() { return mode; }
export function focusInput() { input.focus(); }

export function setMode(m) {
  if (!MODE_HELP[m]) m = 'recommend';
  mode = m;
  for (const b of modeSelect.querySelectorAll('button')) b.classList.toggle('active', b.dataset.mode === m);
  modeHelp.textContent = MODE_HELP[m];
  input.placeholder = {
    polish: 'What should Claude polish? Select text in Overleaf to attach it…',
    recommend: 'Ask for recommendations…  (Enter to send)',
    guided: 'Describe the change you want made…  (Enter to send)',
  }[m];
  try { localStorage.setItem('paper-review.mode', m); } catch { /* ignore */ }
  renderQuick();
}

function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}

// ---------- Context from Overleaf and the comments panel ----------

export function setContext(next) {
  const key = next.selection ? `${next.path}:${next.selection.fromLine}:${next.selection.toLine}:${next.selection.text.length}` : '';
  if (key !== lastSelectionKey) { attachSelection = true; lastSelectionKey = key; }
  context = next;
  renderChips();
  renderQuick();
}

export function attachedSelection() { return attachSelection ? context.selection : null; }

function renderChips() {
  const sel = context.selection;
  chipSel.classList.toggle('hidden', !sel);
  chipSel.classList.toggle('off', !attachSelection);
  if (sel) {
    const lines = sel.toLine - sel.fromLine + 1;
    chipSel.querySelector('span').textContent = `📎 ${basename(context.path) || 'Overleaf'} · ${lines === 1 ? 'selection' : `lines ${sel.fromLine}–${sel.toLine}`}`;
    chipSel.title = attachSelection ? 'Your Overleaf selection is sent with your message. Click × to leave it out.' : 'Not attached. Click × to attach it again.';
  }
  const c = context.comment;
  chipComment.classList.toggle('hidden', !c);
  if (c) chipComment.querySelector('span').textContent = `💬 ${c.id} ${c.summary ? `· ${truncate(c.summary, 40)}` : ''}`;
}

function renderQuick() {
  const buttons = [];
  const add = (key, label, title, disabled = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ghost';
    b.dataset.quick = key;
    b.textContent = label;
    b.title = title;
    b.disabled = disabled || !!busy;
    buttons.push(b);
  };
  const hasSel = !!context.selection;
  if (mode === 'polish') {
    add('polish-selection', 'Polish selection', 'Fix grammar and small slips in the text selected in Overleaf (⌘⇧J)', !hasSel);
    add('polish-section', 'Polish this section', 'Fix grammar and small slips in the section around the cursor in Overleaf');
  } else {
    if (context.comment) add('address', `Address ${context.comment.id}`, 'Work on the selected reviewer comment');
    if (mode === 'recommend') add('walkthrough', 'Walk through open comments', 'Recommendations for every open comment, in paper order');
    if (hasSel) add('improve-selection', 'Improve selection', 'Work on the text selected in Overleaf');
  }
  quick.replaceChildren(...buttons);
}

async function quickAction(key) {
  if (key === 'polish-selection') return send({ question: 'Polish the selected passage.', forceMode: 'polish' });
  if (key === 'polish-section') {
    const s = await hooks.section();
    if (!s?.ok) { hooks.notify(s?.message || 'Put the cursor in the section you want polished in Overleaf.'); return; }
    return send({
      question: `Polish the section${s.title ? ` "${s.title}"` : ''} in ${s.path || 'the open file'} (lines ${s.fromLine}–${s.toLine}). Read it from the file.`,
      display: `Polish ${s.title ? `“${s.title}”` : 'this section'}`,
      forceMode: 'polish',
      skipSelection: true,
    });
  }
  if (key === 'address' && context.comment) return addressComment(context.comment);
  if (key === 'walkthrough') return walkthrough();
  if (key === 'improve-selection') {
    return send({ question: mode === 'guided' ? 'Improve the selected passage.' : 'How should I improve the selected passage?' });
  }
}

export function addressComment(c) {
  const ask = {
    polish: `Fix the small issues raised in reviewer comment ${c.id}.`,
    recommend: `How should I address reviewer comment ${c.id}?`,
    guided: `Address reviewer comment ${c.id}.`,
  }[mode];
  return send({ question: ask, commentOverride: c, skipSelection: true });
}

function walkthrough() {
  const open = hooks.openComments();
  if (!open.length) { hooks.notify('There are no open comments.'); return; }
  const listText = open.map((c) => `- ${c.id} (${c.reviewer}, ${c.kind})${c.location?.file ? ` — ${c.location.file}${c.location.quote ? `: "${truncate(c.location.quote, 80)}"` : ''}` : ' — whole paper'}\n  ${c.text.replace(/\n+/g, ' ')}`).join('\n');
  return send({
    question: `Go through these open reviewer comments in the order they occur in the paper and recommend how to address each one.\n\n${listText}`,
    display: `Walk through ${open.length} open comment${open.length === 1 ? '' : 's'}`,
    forceMode: 'recommend',
    skipSelection: true,
    skipComment: true,
  });
}

// ---------- History ----------

export async function load(projectId) {
  messages = [];
  notes = [];
  messagesEl.replaceChildren(hint());
  if (!projectId) return;
  const chat = await window.paper.chatHistory(projectId);
  messages = chat.messages;
  if (messages.length) messagesEl.replaceChildren();
  for (const m of messages) {
    if (m.role === 'user') messagesEl.append(userBubble(m.text, m.contextLabel, m.mode));
    else messagesEl.append(assistantEl(m).wrap);
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

async function newChat() {
  if (busy) window.paper.stop(busy);
  const id = hooks.projectId();
  if (id) await window.paper.resetChat(id);
  messages = [];
  notes = [];
  messagesEl.replaceChildren(hint());
}

function hint() {
  const h = document.createElement('div');
  h.className = 'chat-hint muted';
  h.innerHTML = `Claude reads the paper from Overleaf and changes it only through Overleaf's editor, so collaborators see each change and ⌘Z in Overleaf undoes it.
<ul>
<li><b>Polish</b>: select text in Overleaf and press <b>Polish selection</b> (⌘⇧J).</li>
<li><b>Recommend</b>: <b>Walk through open comments</b> gives advice in paper order.</li>
<li><b>Guided</b>: press <b>Ask Claude</b> on a comment and approve each step.</li>
</ul>Your Overleaf selection and the comment you clicked are attached automatically.`;
  return h;
}

// ---------- Sending ----------

export async function send({ question, display, forceMode, commentOverride, skipSelection, skipComment }) {
  const projectId = hooks.projectId();
  if (busy || !projectId) {
    if (!projectId) hooks.notify('Open a project in Overleaf first.');
    return;
  }
  if (forceMode && forceMode !== mode) setMode(forceMode);
  const sendMode = mode;
  const requestId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  busy = requestId;
  sendBtn.textContent = 'Stop';
  renderQuick();

  messagesEl.querySelector('.chat-hint')?.remove();
  const ctx = await hooks.buildContext({
    selection: skipSelection ? null : attachedSelection(),
    comment: skipComment ? null : (commentOverride ?? context.comment),
  });
  const shown = display ?? question;
  messagesEl.append(userBubble(shown, ctx.label, sendMode));
  const msg = { id: requestId, role: 'assistant', text: '', mode: sendMode, edits: {} };
  const view = assistantEl(msg, true);
  messagesEl.append(view.wrap);
  scrollToBottom();

  const thinking = document.createElement('div');
  thinking.className = 'thinking';
  thinking.textContent = 'Reading the latest version of the paper';
  view.body.append(thinking);
  await hooks.ensureFresh();
  thinking.textContent = 'Thinking';

  const parts = [];
  if (notes.length) parts.push(`[Since your last reply]\n${notes.map((n) => `- ${n}`).join('\n')}`);
  parts.push(question);
  if (ctx.prompt) parts.push(ctx.prompt);
  const sentNotes = notes;
  notes = [];

  let frame = 0;
  const flush = () => {
    frame = 0;
    const stick = nearBottom();
    renderBody(view.body, msg, true);
    if (stick) scrollToBottom();
  };
  try {
    await window.paper.sendChat(
      { projectId, requestId, mode: sendMode, prompt: parts.join('\n\n'), display: shown, contextLabel: ctx.label, model: getModel() },
      (ev) => {
        if (ev.type === 'text') {
          msg.text += ev.text;
          if (!frame) frame = requestAnimationFrame(flush);
        } else if (ev.type === 'tool') {
          const line = document.createElement('div');
          line.className = 'tool-line';
          line.textContent = `${{ Read: 'Reading', Grep: 'Searching for', Glob: 'Looking for' }[ev.name] || ev.name} ${ev.detail || ''}`;
          view.tools.append(line);
          if (nearBottom()) scrollToBottom();
        } else if (ev.type === 'error') {
          view.wrap.append(errorEl(ev.message));
        }
      },
    );
  } catch (err) {
    view.wrap.append(errorEl(err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')));
    notes = [...sentNotes, ...notes];
  } finally {
    if (frame) cancelAnimationFrame(frame);
    busy = null;
    sendBtn.textContent = 'Send';
    renderQuick();
  }
  renderBody(view.body, msg, false);
  if (msg.text) messages.push(msg);
  if (nearBottom(200)) scrollToBottom();
  if (msg.mode === 'polish') await autoApply(msg, view);
}

// Polish mode: apply every allowed fix, in order, as soon as the answer is complete.
async function autoApply(msg, view) {
  const segs = splitMessage(msg.text).filter((s) => s.type === 'edit' && s.complete && !s.edit.error);
  for (const seg of segs) {
    if (!checkPolish(seg.edit).ok) continue;
    await apply(msg, seg.index, seg.edit, seg.edit.replace, view.body);
  }
}

// ---------- Rendering ----------

function userBubble(text, contextLabel, m) {
  const el = document.createElement('div');
  el.className = 'msg user';
  if (m) {
    const tag = document.createElement('span');
    tag.className = 'mode-tag';
    tag.textContent = MODE_NAME[m] || m;
    el.append(tag);
  }
  el.append(text);
  if (contextLabel) {
    const c = document.createElement('span');
    c.className = 'ctx';
    c.textContent = `📎 ${contextLabel}`;
    el.append(c);
  }
  return el;
}

function assistantEl(msg, streaming = false) {
  const wrap = document.createElement('div');
  wrap.className = 'msg-wrap';
  wrap.dataset.id = msg.id;
  const tools = document.createElement('div');
  const body = document.createElement('div');
  body.className = 'msg assistant';
  wrap.append(tools, body);
  if (!streaming) renderBody(body, msg, false);
  return { wrap, tools, body };
}

function errorEl(text) {
  const e = document.createElement('div');
  e.className = 'msg error';
  e.textContent = text;
  return e;
}

function renderBody(body, msg, streaming) {
  const segs = splitMessage(msg.text);
  const edits = segs.filter((s) => s.type === 'edit');
  const active = msg.mode === 'guided' ? activeStep(msg, edits) : -1;
  const out = [];
  for (const seg of segs) {
    if (seg.type === 'md') {
      if (!seg.text.trim()) continue;
      const div = document.createElement('div');
      div.innerHTML = window.DOMPurify.sanitize(window.marked.parse(seg.text, { gfm: true, breaks: false }));
      out.push(...div.childNodes);
    } else {
      out.push(editCard(msg, seg, edits.length, active, streaming));
    }
  }
  if (!streaming && msg.mode === 'polish' && edits.length) out.push(polishSummary(msg, edits));
  body.replaceChildren(...out);
}

// The first step that hasn't been approved or skipped yet.
function activeStep(msg, edits) {
  for (const s of edits) {
    if (!s.complete || s.edit.error) continue;
    const st = msg.edits?.[s.index]?.status;
    if (!['applied', 'skipped', 'undone'].includes(st)) return s.index;
  }
  return -1;
}

function polishSummary(msg, edits) {
  const applied = edits.filter((s) => msg.edits?.[s.index]?.status === 'applied').length;
  const line = document.createElement('div');
  line.className = 'summary-line';
  line.append(`Applied ${applied} of ${edits.length} fix${edits.length === 1 ? '' : 'es'}.`);
  if (applied > 1) {
    const b = document.createElement('button');
    b.className = 'link';
    b.textContent = 'Undo all';
    b.dataset.msg = msg.id;
    b.dataset.act = 'undo-all';
    line.append(b);
  }
  return line;
}

function editCard(msg, seg, total, active, streaming) {
  const card = document.createElement('div');
  card.className = 'edit-card';
  card.dataset.msg = msg.id;
  card.dataset.index = seg.index;
  const edit = seg.edit;
  const state = msg.edits?.[seg.index] ?? {};

  const head = document.createElement('div');
  head.className = 'e-head';
  if (msg.mode === 'guided') head.append(span('e-step', `Step ${seg.index + 1}${streaming ? '' : ` of ${total}`}`));
  if (msg.mode === 'recommend') head.append(span('e-step', `${seg.index + 1}.`));
  if (edit.file) {
    const f = span('e-file', edit.file);
    f.dataset.act = 'show';
    f.title = 'Show in Overleaf';
    head.append(f);
  }
  if (edit.comment) head.append(span('e-cid', edit.comment));
  if (edit.why) head.append(span('e-why', edit.why));
  card.append(head);

  const diff = document.createElement('div');
  diff.className = 'e-diff';
  if (!seg.complete) {
    card.classList.add('pending-stream');
    diff.textContent = 'Writing the edit…';
    card.append(diff);
    return card;
  }
  if (edit.error) {
    card.classList.add('malformed');
    diff.textContent = `Can't use this edit: ${edit.error}`;
    card.append(diff);
    return card;
  }
  const replaceText = state.replace ?? edit.replace;
  for (const part of wordDiff(edit.find, replaceText)) {
    if (part.op === '=') diff.append(part.text);
    else diff.append(Object.assign(document.createElement(part.op === '-' ? 'del' : 'ins'), { textContent: part.text }));
  }
  card.append(diff);

  if (state.editing) {
    const box = document.createElement('div');
    box.className = 'e-edit';
    const ta = document.createElement('textarea');
    ta.value = replaceText;
    ta.dataset.role = 'replace';
    box.append(ta);
    card.append(box);
  }

  const foot = document.createElement('div');
  foot.className = 'e-foot';
  const status = span('status', '');
  foot.append(status);
  const btn = (act, label, cls = 'ghost') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.dataset.act = act;
    b.textContent = label;
    b.disabled = streaming;
    foot.append(b);
    return b;
  };

  if (msg.mode === 'polish') {
    const check = checkPolish(edit);
    if (!check.ok) {
      setStatus(status, 'rejected', `Not applied: ${check.reason} Use Guided mode for changes like this.`);
      btn('show', 'Show');
    } else if (state.status === 'applied') {
      setStatus(status, 'applied', 'Applied');
      btn('show', 'Show');
      btn('undo', 'Undo');
    } else if (state.status === 'applying') {
      setStatus(status, '', 'Applying…');
    } else if (state.status === 'failed') {
      setStatus(status, 'failed', state.reason || 'Could not apply.');
      btn('show', 'Show');
      btn('apply', 'Retry');
    } else if (state.status === 'undone') {
      setStatus(status, 'undone', 'Undone');
      btn('apply', 'Apply again');
    } else {
      setStatus(status, '', streaming ? '' : 'Not applied');
      if (!streaming) btn('apply', 'Apply', '');
    }
  } else if (msg.mode === 'recommend') {
    // Suggestions only: there is deliberately no way to apply these from here.
    setStatus(status, state.status === 'done' ? 'done' : '', state.status === 'done' ? 'Done' : 'Suggestion');
    btn('show', 'Show in Overleaf');
    btn('copy', 'Copy new text');
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.act = 'done';
    cb.checked = state.status === 'done';
    label.append(cb, 'Done');
    foot.append(label);
  } else if (msg.mode === 'guided') {
    if (state.status === 'applied') {
      setStatus(status, 'applied', 'Approved and applied');
      btn('show', 'Show');
      btn('undo', 'Undo');
    } else if (state.status === 'skipped') {
      setStatus(status, 'skipped', 'Skipped');
    } else if (state.status === 'undone') {
      setStatus(status, 'undone', 'Applied, then undone');
    } else if (seg.index === active) {
      card.classList.add('active');
      if (state.status === 'applying') setStatus(status, '', 'Applying…');
      else if (state.status === 'failed') setStatus(status, 'failed', state.reason || 'Could not apply.');
      else setStatus(status, '', streaming ? '' : 'Waiting for your approval');
      if (!streaming) {
        btn('show', 'Show');
        btn('edit', state.editing ? 'Done editing' : 'Edit');
        btn('skip', 'Skip');
        btn('approve', state.status === 'failed' ? 'Retry' : 'Approve & apply', '');
      }
    } else {
      card.classList.add('locked');
      setStatus(status, '', active >= 0 ? `Waiting for step ${active + 1}` : '');
    }
  }
  card.append(foot);
  return card;
}

function setStatus(el, cls, text) {
  el.className = `status ${cls}`;
  el.textContent = text;
}

function span(cls, text) {
  const s = document.createElement('span');
  s.className = cls;
  s.textContent = text;
  return s;
}

// ---------- Acting on edit cards ----------

function lookup(target) {
  const card = target.closest('.edit-card');
  if (!card) return null;
  const msg = messages.find((m) => m.id === card.dataset.msg);
  if (!msg) return null;
  const index = Number(card.dataset.index);
  const seg = splitMessage(msg.text).find((s) => s.type === 'edit' && s.index === index);
  const body = card.closest('.msg.assistant');
  return seg ? { msg, index, edit: seg.edit, card, body } : null;
}

async function onCardClick(e) {
  const undoAll = e.target.closest('[data-act="undo-all"]');
  if (undoAll) {
    const msg = messages.find((m) => m.id === undoAll.dataset.msg);
    const body = undoAll.closest('.msg.assistant');
    const applied = Object.entries(msg?.edits ?? {}).filter(([, s]) => s.status === 'applied').map(([i]) => Number(i)).reverse();
    for (const i of applied) await undo(msg, i, body);
    return;
  }
  const actEl = e.target.closest('[data-act]');
  if (!actEl || actEl.dataset.act === 'done') return;
  const it = lookup(actEl);
  if (!it) return;
  const { msg, index, edit, card, body } = it;
  const state = msg.edits?.[index] ?? {};
  const act = actEl.dataset.act;

  if (act === 'show') {
    const quote = state.status === 'applied' ? state.after : edit.find;
    const r = await hooks.reveal(state.file || edit.file, quote);
    if (!r.ok) hooks.notify(r.message);
  } else if (act === 'copy') {
    await navigator.clipboard.writeText(edit.replace);
    actEl.textContent = 'Copied';
    setTimeout(() => { actEl.textContent = 'Copy new text'; }, 1200);
  } else if (act === 'apply') {
    if (msg.mode !== 'polish' || !checkPolish(edit).ok) return;
    await apply(msg, index, edit, edit.replace, body);
  } else if (act === 'approve') {
    if (msg.mode !== 'guided' || index !== activeStep(msg, splitMessage(msg.text).filter((s) => s.type === 'edit'))) return;
    const ta = card.querySelector('textarea[data-role="replace"]');
    const replaceText = ta ? ta.value : (state.replace ?? edit.replace);
    if (replaceText !== edit.replace) note(`The author changed step ${index + 1}'s new text before approving it. It now reads: "${replaceText}"`);
    await apply(msg, index, edit, replaceText, body);
  } else if (act === 'edit') {
    const ta = card.querySelector('textarea[data-role="replace"]');
    const next = { ...state, editing: !state.editing };
    if (ta) next.replace = ta.value;
    setState(msg, index, next, body, false);
  } else if (act === 'skip') {
    setState(msg, index, { status: 'skipped' }, body);
    note(`The author skipped step ${index + 1}${edit.file ? ` (${edit.file})` : ''}.`);
  } else if (act === 'undo') {
    await undo(msg, index, body);
  }
}

function onCardChange(e) {
  if (e.target.dataset.act !== 'done') return;
  const it = lookup(e.target);
  if (!it) return;
  setState(it.msg, it.index, { status: e.target.checked ? 'done' : null }, it.body);
  if (e.target.checked) note(`The author made recommendation ${it.index + 1} (${it.edit.file}) themselves.`);
}

async function apply(msg, index, edit, replaceText, body) {
  setState(msg, index, { ...(msg.edits?.[index] ?? {}), status: 'applying', editing: false }, body, false);
  const r = await hooks.applyEdit({ ...edit, replace: replaceText }, `${msg.id}:${index}`);
  if (r.ok) {
    setState(msg, index, { status: 'applied', file: r.path || edit.file, before: r.before, after: replaceText, replace: replaceText }, body);
    if (msg.mode === 'guided') note(`Step ${index + 1} (${edit.file}) was approved and applied.`);
  } else {
    setState(msg, index, { status: 'failed', reason: r.message, replace: replaceText }, body);
  }
}

async function undo(msg, index, body) {
  const state = msg.edits?.[index];
  if (state?.status !== 'applied') return;
  const r = await hooks.undoEdit(state, `${msg.id}:${index}`);
  if (r.ok) {
    setState(msg, index, { ...state, status: 'undone' }, body);
    note(`The author undid the change in ${state.file} ("${truncate(state.after, 60)}" is back to "${truncate(state.before, 60)}").`);
  } else {
    hooks.notify(`Couldn't undo: ${r.message} You can still undo it in Overleaf with ⌘Z or from Overleaf's history.`);
  }
}

function setState(msg, index, state, body, persist = true) {
  msg.edits = { ...(msg.edits ?? {}), [index]: state };
  if (body) renderBody(body, msg, false);
  if (persist && state.status !== 'applying') {
    const { editing, ...saved } = state;
    window.paper.setEditState(hooks.projectId(), msg.id, index, saved);
  }
}

function note(text) { notes.push(text); }

// ---------- Helpers ----------

const basename = (p) => (p ? p.split('/').pop() : '');
const truncate = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s ?? '');
function nearBottom(px = 80) { return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < px; }
function scrollToBottom() { messagesEl.scrollTop = messagesEl.scrollHeight; }
