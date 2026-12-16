// The Structure view: a live drawing of the paper's skeleton beside (Split) or in place of
// (Structure) the editor. It follows the text as you type. Only naming the topics asks Claude.
import { renderStructure, THEMES, MAX_TOPICS } from '/lib/structure-svg.js';
import { drag } from './layout.js';

const $ = (id) => document.getElementById(id);
const STORE_KEY = 'paper-review.structure';
const VIEWS = ['overleaf', 'split', 'structure'];

let h; // helpers from app.js
let view = 'overleaf';
let data = null;
let drawn = null; // the current drawing's width, and where its spine and bones are
// Where the pane is looking. `zoom` is relative to fitting the pane's width. `x` is the middle of
// the pane, measured from the spine so the view holds still as the drawing grows (null: centered).
// `y` is the top of the pane. Both are in the drawing's own units.
const camera = { zoom: 1, x: null, y: 0 };
let panning = false;
let onlyTopic = null; // a topic picked in the legend: its index, or 'other'
let request = null; // the Claude run in progress

// Text from the editor that is newer than Claude's copy of the project, by file.
const open = new Map();
let lastPath = null;
let changed = true;
let refreshing = null;
let cursor = null; // { path, line }

const dark = window.matchMedia('(prefers-color-scheme: dark)');
const theme = () => (dark.matches ? 'dark' : 'light');

const canvas = document.createElement('canvas').getContext('2d');
function measure(text, size, weight = 400) {
  canvas.font = `${weight} ${size}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Helvetica, Arial, sans-serif`;
  return canvas.measureText(text).width;
}

export function initStructure(helpers) {
  h = helpers;
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { /* storage unavailable */ }
  if (saved.width) $('structure').style.setProperty('--structure-width', `${saved.width}px`);

  $('view-select').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (b) setView(b.dataset.view);
  });
  $('structure-find').addEventListener('click', findTopics);
  $('structure-edit').addEventListener('click', () => ($('topic-form').classList.contains('hidden') ? showTopicForm() : hideTopicForm()));
  $('structure-in').addEventListener('click', () => zoomBy(1.25));
  $('structure-out').addEventListener('click', () => zoomBy(1 / 1.25));
  $('structure-fit').addEventListener('click', fit);
  $('structure-export').addEventListener('click', exportImage);

  const layout = $('layout');
  drag($('structure-gutter'), (e) => {
    const box = $('left').getBoundingClientRect();
    const width = Math.min(Math.max(box.right - e.clientX, 280), box.width - 280);
    $('structure').style.setProperty('--structure-width', `${width}px`);
  }, () => { layout.classList.remove('dragging'); save(); }, () => layout.classList.add('dragging'));

  const pane = $('structure-view');
  pane.addEventListener('pointerover', (e) => hover(e.target));
  pane.addEventListener('pointerleave', () => hover(null));
  pane.addEventListener('focusin', (e) => {
    if (e.target !== pane && e.target.matches(':focus-visible')) bringIntoView(e.target);
    hover(e.target);
  });
  pane.addEventListener('focusout', () => hover(null));
  pane.addEventListener('keydown', onKey);
  pane.addEventListener('wheel', (e) => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : 1; // some mice count in lines
    if (e.ctrlKey || e.metaKey) { // pinch, or ⌘-scroll
      const box = pane.getBoundingClientRect();
      const by = Math.max(-30, Math.min(30, e.deltaY * unit)); // a mouse wheel moves in big steps
      zoomBy(Math.exp(-by * 0.01), e.clientX - box.left, e.clientY - box.top);
    } else panBy(e.deltaX * unit, e.deltaY * unit);
  }, { passive: false });
  dragToPan(pane);
  $('structure-legend').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-topic]');
    if (!b) return;
    onlyTopic = onlyTopic === b.dataset.topic ? null : b.dataset.topic;
    drawLegend();
    markTopic();
  });

  let width = 0;
  new ResizeObserver(() => {
    if (Math.abs(pane.clientWidth - width) < 4) { look(); return; }
    width = pane.clientWidth;
    draw();
  }).observe(pane);
  dark.addEventListener('change', () => { drawLegend(); draw(); });
  setView(VIEWS.includes(saved.view) ? saved.view : 'overleaf');
}

function save() {
  const width = parseFloat($('structure').style.getPropertyValue('--structure-width')) || null;
  try { localStorage.setItem(STORE_KEY, JSON.stringify({ view, width })); } catch { /* storage unavailable */ }
}

const visible = () => view !== 'overleaf';

export function setView(next) {
  view = next;
  for (const v of VIEWS) $('left').classList.toggle(`view-${v}`, v === view);
  for (const b of $('view-select').querySelectorAll('button')) b.classList.toggle('active', b.dataset.view === view);
  save();
  if (visible()) refresh();
}

// ---------- Following the paper ----------

export function setProject() {
  if (request) window.paper.stop(request);
  open.clear();
  data = null;
  lastPath = null;
  cursor = null;
  changed = true;
  onlyTopic = null;
  fit();
  hideTopicForm();
  drawLegend();
  draw();
  refresh();
}

// The project was just downloaded again, so it is newer than anything kept here.
export function copied() {
  open.clear();
  changed = true;
  refresh();
}

// The app changed a file in Overleaf (an edit was applied or undone).
export function fileChanged(path, text) {
  open.set(path, text);
  changed = true;
  refresh();
}

// Called about once a second with the editor's state.
export function tick(status) {
  cursor = status.path ? { path: status.path, line: status.cursorLine } : null;
  if (visible()) refresh().then(markCursor);
}

function refresh() {
  if (!visible() || !h.projectId()) return Promise.resolve();
  refreshing ??= update().catch((err) => setStatus(clean(err), true)).finally(() => { refreshing = null; });
  return refreshing;
}

async function update() {
  const id = h.projectId();
  const doc = await h.getDoc();
  if (h.projectId() !== id) return;
  if (doc.ok && doc.path) {
    // Just after a switch, the editor can still hold the previous file's text: wait a turn.
    const switched = lastPath && doc.path !== lastPath;
    lastPath = doc.path;
    if (!switched && /\.tex$/i.test(doc.path) && open.get(doc.path) !== doc.text) { open.set(doc.path, doc.text); changed = true; }
  }
  if (!changed && data) return;
  changed = false;
  let next;
  try {
    next = await window.paper.structure(id, Object.fromEntries(open));
  } catch (err) {
    changed = true;
    throw err;
  }
  if (h.projectId() !== id) return;
  data = next;
  drawLegend();
  draw();
  if (changed) await update(); // something changed while this was being worked out
}

// ---------- Drawing ----------

function draw() {
  if (!visible()) return;
  const pane = $('structure-view');
  if (!data?.sections.length) {
    drawn = null;
    const note = document.createElement('p');
    note.className = 'empty muted';
    note.textContent = !h.projectId() ? 'Open a project in Overleaf to see its structure.'
      : data ? 'No sections or paragraphs yet. They appear here as you write.' : 'Reading the paper…';
    pane.replaceChildren(note);
    return;
  }
  const wanted = Math.max(420, pane.clientWidth / 0.95);
  const { svg, width, spine, bones } = renderStructure(data, { theme: theme(), targetWidth: wanted, measure });
  pane.innerHTML = svg; // built from escaped text only
  pane.style.background = THEMES[theme()].bg; // the drawing can be moved off its own background
  drawn = { width, spine, bones };
  look();
  markTopic();
  markCursor();
  $('structure-tip').classList.add('hidden');
}

// ---------- Moving around ----------

const MIN_SCALE = 0.1;
const MAX_SCALE = 8;

// The pane's size, and how many pixels one unit of the drawing takes at zoom 1.
function frame() {
  const { clientWidth: w, clientHeight: h } = $('structure-view');
  return { w, h, base: Math.max(0.5, Math.min(1.4, w / drawn.width)) };
}

// Point the drawing at the camera. The SVG always fills the pane; only its viewBox moves, so it
// stays sharp at any zoom.
function look() {
  const svg = svgEl();
  if (!svg || !drawn) return;
  const { w, h, base } = frame();
  if (!w || !h) return;
  camera.zoom = Math.min(MAX_SCALE / base, Math.max(MIN_SCALE / base, camera.zoom));
  const scale = base * camera.zoom;
  // Go anywhere, as long as a third of the pane (or half of a small drawing) still shows the paper.
  const clamp = (v, size, from, to) => {
    const keep = Math.min(size / 3 / scale, (to - from) / 2);
    return Math.min(to - keep, Math.max(from + keep - size / scale, v));
  };
  const { bones } = drawn;
  const left = clamp((camera.x == null ? drawn.width / 2 : drawn.spine + camera.x) - w / scale / 2, w, bones.left, bones.right);
  if (camera.x != null) camera.x = left + w / scale / 2 - drawn.spine;
  camera.y = clamp(camera.y, h, bones.top, bones.bottom);
  svg.setAttribute('viewBox', `${left} ${camera.y} ${w / scale} ${h / scale}`);
}

// Move the view by this many pixels.
function panBy(dx, dy) {
  if (!drawn) return;
  const scale = frame().base * camera.zoom;
  if (dx) camera.x = (camera.x ?? drawn.width / 2 - drawn.spine) + dx / scale;
  camera.y += dy / scale;
  look();
  hover(null);
}

// Zoom, keeping the point at (px, py) in the pane where it is. Without one, the middle.
function zoomBy(factor, px, py) {
  if (!drawn) return;
  const { w, h, base } = frame();
  const before = base * camera.zoom;
  const after = Math.min(MAX_SCALE, Math.max(MIN_SCALE, before * factor));
  const moved = 1 / before - 1 / after;
  if (px != null) camera.x = (camera.x ?? drawn.width / 2 - drawn.spine) + (px - w / 2) * moved;
  camera.y += (py ?? h / 2) * moved;
  camera.zoom = after / base;
  look();
  hover(null);
}

function fit() {
  Object.assign(camera, { zoom: 1, x: null, y: 0 });
  look();
}

// Move just enough to show a mark that is outside the pane.
function bringIntoView(mark) {
  const pane = $('structure-view').getBoundingClientRect();
  const box = mark.getBoundingClientRect();
  const gap = (lo, hi, from, to) => (lo < from + 40 ? lo - from - 40 : hi > to - 40 ? hi - to + 40 : 0);
  const dx = gap(box.left, box.right, pane.left, pane.right);
  const dy = gap(box.top, box.bottom, pane.top, pane.bottom);
  if (dx || dy) panBy(dx, dy);
}

// Drag anywhere to move. A press that doesn't move is still a click on what is under it.
function dragToPan(pane) {
  let last = null;
  let moved = false;
  pane.addEventListener('pointerdown', (e) => {
    moved = false;
    if (e.button === 0 && drawn) last = { x: e.clientX, y: e.clientY };
  });
  pane.addEventListener('pointermove', (e) => {
    if (!last) return;
    if (!(e.buttons & 1)) { stop(); return; }
    if (!panning) {
      if (Math.hypot(e.clientX - last.x, e.clientY - last.y) < 4) return;
      moved = true;
      panning = true;
      pane.setPointerCapture(e.pointerId);
      $('layout').classList.add('panning');
    }
    panBy(last.x - e.clientX, last.y - e.clientY);
    last = { x: e.clientX, y: e.clientY };
  });
  const stop = () => {
    last = null;
    panning = false;
    $('layout').classList.remove('panning');
  };
  pane.addEventListener('pointerup', stop);
  pane.addEventListener('pointercancel', stop);
  pane.addEventListener('click', (e) => { if (!moved) go(e.target); });
}

function onKey(e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const keys = {
    Enter: () => go(e.target),
    ' ': () => go(e.target),
    ArrowLeft: () => panBy(-60, 0),
    ArrowRight: () => panBy(60, 0),
    ArrowUp: () => panBy(0, -60),
    ArrowDown: () => panBy(0, 60),
    '+': () => zoomBy(1.25),
    '=': () => zoomBy(1.25),
    '-': () => zoomBy(1 / 1.25),
    0: fit,
  };
  if (!keys[e.key]) return;
  e.preventDefault();
  keys[e.key]();
}

function drawLegend() {
  const has = !!data?.topics.length;
  $('structure-find').textContent = request ? 'Stop' : has ? 'Update topics' : 'Find topics with Claude';
  $('structure-find').classList.toggle('ghost', has && !request);
  $('structure-find').disabled = !data?.paragraphs.length && !request;
  $('structure-edit').disabled = !data || !!request;
  $('structure-export').disabled = !data?.paragraphs.length;
  const box = $('structure-legend');
  box.replaceChildren();
  if (!data?.paragraphs.length) return;
  const colors = THEMES[theme()];
  if (has) {
    const count = (t) => data.paragraphs.filter((p) => String(p.topic ?? 'other') === t).length;
    [...data.topics.map((t, i) => [String(i), t.name, colors.topics[i]]), ['other', 'other', colors.other]].forEach(([key, name, color]) => {
      const b = document.createElement('button');
      b.className = 'topic-key';
      b.dataset.topic = key;
      b.classList.toggle('active', onlyTopic === key);
      b.setAttribute('aria-pressed', String(onlyTopic === key));
      b.title = onlyTopic === key ? 'Show every topic' : `Show only "${name}"`;
      const dot = document.createElement('i');
      dot.style.background = color;
      b.append(dot, `${name} (${count(key)})`);
      box.append(b);
    });
  }
  const s = data.stats;
  const note = document.createElement('span');
  note.className = 'muted small-text';
  const plural = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
  note.textContent = `${plural(s.paragraphs, 'paragraph')} · ${plural(s.sentences, 'sentence')} · ${plural(s.wording, 'shared-wording link')} (solid) · ${plural(s.references, 'cross-reference')} (dashed)`;
  box.append(note);
}

// ---------- Pointing at things ----------

const svgEl = () => $('structure-view').querySelector('svg');

// Ring the paragraph the cursor is in.
function markCursor() {
  const svg = svgEl();
  if (!svg || !data) return;
  svg.querySelector('.para.here')?.classList.remove('here');
  if (!cursor) return;
  const p = data.paragraphs.findLast((x) => x.file === cursor.path && x.fromLine <= cursor.line);
  if (p && cursor.line <= p.toLine + 1) svg.querySelector(`.para[data-p="${p.index}"]`)?.classList.add('here');
}

function markTopic() {
  const svg = svgEl();
  if (!svg) return;
  svg.classList.toggle('one-topic', onlyTopic != null);
  for (const g of svg.querySelectorAll('.para')) g.classList.toggle('picked', g.dataset.topic === onlyTopic);
}

const sectionName = (s) => [s.number, s.title || 'Untitled'].filter(Boolean).join(' ');
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

// Highlight a paragraph's connections (or a whole section's) and say what they are.
function hover(target) {
  const svg = svgEl();
  const tip = $('structure-tip');
  if (!svg || !data) return;
  if (panning) target = null;
  const para = target?.closest?.('.para');
  const head = target?.closest?.('.head');
  const empty = target?.closest?.('.empty[data-empty]');
  svg.classList.toggle('hovering', !!(para || head));
  for (const el of svg.querySelectorAll('.on')) el.classList.remove('on');
  if (!para && !head && !empty) { tip.classList.add('hidden'); return; }

  const lines = [];
  if (para || head) {
    const mine = new Set(para ? [Number(para.dataset.p)] : data.paragraphs.filter((p) => inSection(p.section, Number(head.dataset.s))).map((p) => p.index));
    const on = new Set(mine);
    const joined = [];
    data.links.forEach((l, i) => {
      const from = mine.has(l.from);
      const to = l.to != null ? mine.has(l.to) : !!head && Number(head.dataset.s) === l.toSection;
      if (!from && !to) return;
      svg.querySelectorAll('.links .link')[i]?.classList.add('on');
      on.add(l.from);
      if (l.to != null) on.add(l.to);
      joined.push({ l, from });
    });
    for (const i of on) svg.querySelector(`.para[data-p="${i}"]`)?.classList.add('on');
    if (para) {
      const p = data.paragraphs[Number(para.dataset.p)];
      const nth = data.paragraphs.filter((x) => x.section === p.section && x.index <= p.index).length;
      lines.push(['b', `${sectionName(data.sections[p.section])}, paragraph ${nth}`]);
      const topic = data.topics.length ? `${p.topic == null ? 'other' : data.topics[p.topic].name} · ` : '';
      lines.push(['muted', `${topic}${p.sentences.length} sentence${p.sentences.length === 1 ? '' : 's'} · ${p.words} words`]);
      lines.push(['', clip(p.sentences[0]?.text ?? '', 180)]);
      for (const { l, from } of joined.slice(0, 5)) {
        const other = from ? (l.to != null ? data.sections[data.paragraphs[l.to].section] : data.sections[l.toSection]) : data.sections[data.paragraphs[l.from].section];
        lines.push(['muted', l.type === 'reference' ? `${from ? 'Refers to' : 'Referred to from'} ${clip(sectionName(other), 60)}` : `↔ ${clip(sectionName(other), 50)}: ${l.words.join(', ')}`]);
      }
      if (joined.length > 5) lines.push(['muted', `and ${joined.length - 5} more`]);
    } else {
      lines.push(['b', sectionName(data.sections[Number(head.dataset.s)])]);
      lines.push(['muted', `${mine.size} paragraph${mine.size === 1 ? '' : 's'}, joined to other sections by ${joined.length} link${joined.length === 1 ? '' : 's'}`]);
    }
  } else {
    const s = data.sections[Number(empty.dataset.empty)];
    lines.push(['b', sectionName(s)], ['muted', s.hasOther ? 'No paragraphs: only figures, tables or equations.' : 'Nothing written here yet.']);
  }
  tip.replaceChildren(...lines.filter(([, t]) => t).map(([cls, text]) => {
    const el = document.createElement('div');
    if (cls) el.className = cls;
    el.textContent = text;
    return el;
  }));
  tip.classList.remove('hidden');
  // Docked to the bottom of the pane (or the top, when pointing near the bottom), to keep it
  // away from the mark and most of its links.
  const pane = $('structure-view').getBoundingClientRect();
  const mark = (para ?? head ?? empty).getBoundingClientRect();
  tip.classList.toggle('at-top', mark.bottom > pane.bottom - tip.offsetHeight - 24);
  tip.style.top = tip.classList.contains('at-top') ? `${$('structure-view').offsetTop + 8}px` : '';
}

// Whether section `i` is `top` or one of its subsections.
function inSection(i, top) {
  if (i === top) return true;
  if (i < top) return false;
  for (let k = top + 1; k <= i; k++) if (data.sections[k].level <= data.sections[top].level) return false;
  return true;
}

// Jump to a paragraph or heading in Overleaf.
async function go(target) {
  const para = target.closest?.('.para');
  const mark = para || target.closest?.('.head') || target.closest?.('.empty[data-empty]');
  if (!mark || !data) return;
  const item = para ? data.paragraphs[Number(para.dataset.p)] : data.sections[Number(mark.dataset.s ?? mark.dataset.empty)];
  const line = item.fromLine ?? item.line;
  if (!item.quote) return;
  if (view === 'structure') {
    setView('split');
    draw(); // for the narrower pane, so the passage can be kept in sight
    const same = para ? `.para[data-p="${para.dataset.p}"]` : mark.dataset.s ? `.head[data-s="${mark.dataset.s}"]` : `.empty[data-empty="${mark.dataset.empty}"]`;
    const now = svgEl()?.querySelector(same);
    if (now) bringIntoView(now);
  }
  let r = await h.reveal(item.file, item.quote, line);
  // The passage changed since it was drawn: its first words usually still find it.
  if (!r.ok && item.quote.length > 60) r = await h.reveal(item.file, item.quote.slice(0, 60), line);
  if (!r.ok) h.notify(r.message);
}

// ---------- Topics ----------

let statusTimer;
function setStatus(text, bad = false) {
  const el = $('structure-status');
  clearTimeout(statusTimer);
  el.textContent = text;
  el.title = text;
  el.style.color = bad ? 'var(--bad)' : '';
  if (text && !request) statusTimer = setTimeout(() => setStatus(''), bad ? 15000 : 5000);
}

async function findTopics() {
  if (request) { window.paper.stop(request); return; }
  const projectId = h.projectId();
  if (!projectId) return;
  const requestId = `topics-${Date.now()}`;
  request = requestId;
  hideTopicForm();
  drawLegend();
  setStatus('Claude is reading the paper…');
  let message = '';
  let bad = false;
  try {
    await h.ensureFresh();
    const res = await window.paper.findTopics({ projectId, requestId, model: h.model() }, (ev) => {
      if (ev.type === 'tool' && request === requestId) setStatus(`Claude: ${ev.name} ${ev.detail || ''}`);
    });
    message = res.ok ? 'Topics updated.' : 'Stopped.';
  } catch (err) {
    message = clean(err);
    bad = true;
  }
  request = null;
  drawLegend();
  if (h.projectId() !== projectId) { setStatus(''); return; }
  onlyTopic = null;
  changed = true;
  await refresh();
  setStatus(message, bad);
}

function hideTopicForm() { $('topic-form').classList.add('hidden'); }

function showTopicForm() {
  if (!data) return;
  const form = $('topic-form');
  const rows = document.createElement('div');
  rows.className = 'topic-rows';
  const add = document.createElement('button');
  const colors = THEMES[theme()].topics;
  const recolor = () => {
    [...rows.children].forEach((r, i) => { r.querySelector('i').style.background = colors[i]; });
    add.disabled = rows.children.length >= MAX_TOPICS;
  };
  const addRow = (t = { name: '', keywords: [] }) => {
    const row = document.createElement('div');
    row.className = 'topic-row';
    const name = Object.assign(document.createElement('input'), { value: t.name, placeholder: 'Topic name', maxLength: 60 });
    const keys = Object.assign(document.createElement('textarea'), { value: t.keywords.join(', '), rows: 2, placeholder: 'Words and phrases that mark this topic, separated by commas' });
    const del = Object.assign(document.createElement('button'), { type: 'button', className: 'icon-btn', textContent: '×', title: 'Remove this topic' });
    del.addEventListener('click', () => { row.remove(); recolor(); });
    row.append(document.createElement('i'), name, keys, del);
    rows.append(row);
    recolor();
    return name;
  };
  Object.assign(add, { type: 'button', className: 'ghost small', textContent: 'Add topic', title: `Up to ${MAX_TOPICS}, so the colors stay easy to tell apart` });
  add.addEventListener('click', () => addRow().focus());
  const ok = Object.assign(document.createElement('button'), { type: 'submit', className: 'small', textContent: 'Save' });
  const cancel = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost small', textContent: 'Cancel' });
  cancel.addEventListener('click', hideTopicForm);
  const foot = document.createElement('div');
  foot.className = 'row';
  foot.append(ok, cancel, add);
  form.replaceChildren(rows, foot);
  if (data.topics.length) data.topics.forEach((t) => addRow(t)); else addRow();
  recolor();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const topics = [...rows.children].map((r) => ({ name: r.querySelector('input').value, keywords: r.querySelector('textarea').value.split(/[,\n]/) }));
    try {
      await window.paper.setTopics(h.projectId(), topics);
      hideTopicForm();
      onlyTopic = null;
      changed = true;
      await refresh();
    } catch (err) { setStatus(clean(err), true); }
  };
  form.classList.remove('hidden');
}

// ---------- Export ----------

// The figure as a standalone image, with the paper's title, central message and a legend.
export async function exportFigure() {
  const { svg, width, height } = renderStructure(data, {
    theme: 'light', targetWidth: 1280, measure,
    frame: { title: data.title || h.projectName(), message: data.message },
  });
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();
  const scale = Math.min(2, 16000 / Math.max(width, height));
  const sheet = document.createElement('canvas');
  sheet.width = Math.round(width * scale);
  sheet.height = Math.round(height * scale);
  sheet.getContext('2d').drawImage(img, 0, 0, sheet.width, sheet.height);
  return { svg, png: sheet.toDataURL('image/png').split(',')[1] };
}

async function exportImage() {
  if (!data?.paragraphs.length) return;
  try {
    const file = await window.paper.exportStructure(h.projectId(), await exportFigure());
    if (file) setStatus(`Saved ${file.split('/').pop()}`);
  } catch (err) { setStatus(clean(err), true); }
}

const clean = (err) => String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
