// End-to-end test: runs the real app against a fake Overleaf (real CodeMirror 6, Overleaf's
// file-tree markup) and a fake `claude` command. Run with: npx electron test/e2e.js
import { app, BrowserWindow, webContents } from 'electron';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { zipSync, strToU8 } from 'fflate';
import { overleafBridge } from '../lib/overleaf-bridge.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-review-e2e-'));
const PROJECT = 'abcdef0123456789abcdef01';
const dataDir = path.join(tmp, 'data');
const logFile = path.join(tmp, 'claude.log');
process.env.PAPER_REVIEW_DATA = dataDir;
process.env.PAPER_REVIEW_HIDDEN = '1';
process.env.CLAUDE_BIN = path.join(here, 'fake-claude.js');
process.env.FAKE_CLAUDE_LOG = logFile;
fs.chmodSync(process.env.CLAUDE_BIN, 0o755);

const docs = {
  'main.tex': '\\documentclass{article}\n\\begin{document}\n\\section{Introduction}\n\\input{sections/intro}\n\\section{Method}\nWe propose a  approach for the the problem.\n\\end{document}\n',
  'sections/intro.tex': 'The results shows that our method work well~\\cite{a}.\nPrior work exists.\n',
};

// ---------- Fake Overleaf server ----------

const bundle = buildSync({ entryPoints: [path.join(here, 'fixture/fake-overleaf.src.js')], bundle: true, write: false, format: 'iife', logLevel: 'error' }).outputFiles[0].text;
const page = () => `<!doctype html><html><head><meta name="ol-projectName" content="Test Paper"><title>Test Paper - Overleaf</title>
<style>body{margin:0;display:flex;height:100vh}.file-tree{width:200px}#editor{flex:1}.cm-editor{height:100%}</style></head>
<body><div class="file-tree"><ul class="list-unstyled file-tree-folder-list file-tree-list" role="tree" id="tree" data-testid="file-tree-list-root"></ul></div>
<div id="editor"></div><script>window.__INITIAL_DOCS__=${JSON.stringify(docs).replace(/</g, '\\u003c')}</script><script src="/bundle.js"></script></body></html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/project') { res.writeHead(302, { Location: `/project/${PROJECT}` }); return res.end(); }
  if (req.url === `/project/${PROJECT}`) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page()); }
  if (req.url === '/bundle.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(bundle); }
  if (req.url === `/project/${PROJECT}/download/zip`) {
    const zip = zipSync(Object.fromEntries(Object.entries(docs).map(([k, v]) => [k, strToU8(v)])));
    res.writeHead(200, { 'Content-Type': 'application/zip' });
    return res.end(Buffer.from(zip));
  }
  if (req.url === '/save' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { const { path: p, text } = JSON.parse(body); docs[p] = text; res.end('ok'); });
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ overleafUrl: `http://localhost:${port}` }));

// ---------- Helpers ----------

let failures = 0;
const check = (cond, label, detail = '') => {
  console.log(`${cond ? '✔' : '✘'} ${label}${!cond && detail ? `\n    ${detail}` : ''}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 15000) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* keep waiting */ }
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for: ${label}`);
    await sleep(150);
  }
}

await import('../main.js');
// Electron fires 'ready' only after this module's top-level code finishes, so the test body
// runs from a ready callback rather than awaiting it here.
app.whenReady().then(run);

async function run() {
const win = await until(() => BrowserWindow.getAllWindows()[0], 'window');
const ui = (js) => win.webContents.executeJavaScript(js);
const guest = () => webContents.getAllWebContents().find((w) => w.getType() === 'webview');
const inPage = (js) => guest().executeJavaScript(js);
const bridge = (method, args) => inPage(`(${overleafBridge.toString()})(${JSON.stringify(method)}, ${JSON.stringify(args)})`);
const click = (selector) => ui(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('missing ${selector.replace(/'/g, '')}'); el.click(); return true; })()`);
async function sendChat(mode, text) {
  await click(`#mode-select button[data-mode="${mode}"]`);
  await ui(`document.getElementById('chat-input').value = ${JSON.stringify(text)}; document.getElementById('chat-form').requestSubmit(); true`);
  await until(() => ui(`document.getElementById('chat-send').textContent === 'Send' && document.querySelectorAll('.msg-wrap').length`), `${mode} reply`);
}
const lastMsg = (sel) => `[...document.querySelectorAll('.msg-wrap')].pop().querySelectorAll(${JSON.stringify(sel)})`;

try {
  // ---------- Project detection and snapshot ----------
  await until(() => ui(`document.getElementById('project-name').textContent === 'Test Paper'`), 'project name from Overleaf');
  check(true, 'detects the open Overleaf project and its name');
  const snapshot = path.join(dataDir, 'projects', PROJECT, 'snapshot');
  await until(() => fs.existsSync(path.join(snapshot, 'sections/intro.tex')), 'snapshot download');
  check(fs.readFileSync(path.join(snapshot, 'main.tex'), 'utf8') === docs['main.tex'], 'copies the project for Claude through the Overleaf session');

  // ---------- Bridge, directly ----------
  await until(async () => (await bridge('status')).editor, 'editor ready');
  const st = await bridge('status');
  check(st.path === 'main.tex' && st.projectId === PROJECT && st.projectName === 'Test Paper', 'status reads file, project id and name', JSON.stringify(st));
  const opened = await bridge('openFile', { path: 'sections/intro.tex' });
  check(opened.ok && (await inPage('window.__fake.current()')) === 'sections/intro.tex', 'opens a file inside a folder through the file tree', JSON.stringify(opened));
  check((await bridge('getDoc')).text === docs['sections/intro.tex'], 'reads the open document');
  const amb = await bridge('replace', { path: 'main.tex', find: 'the', replace: 'THE' });
  check(amb.reason === 'ambiguous', 'refuses to change text that appears more than once', JSON.stringify(amb));
  const nf = await bridge('replace', { path: 'main.tex', find: 'no such sentence', replace: 'x' });
  check(nf.reason === 'not-found', 'reports text that is not there');
  const ws = await bridge('reveal', { path: 'main.tex', quote: 'We   propose a\napproach' });
  check(ws.ok, 'finds a passage despite whitespace differences');
  await inPage('void 0');
  const sel = await bridge('status');
  check(sel.selection?.text === 'We propose a  approach' && sel.selection.fromLine === 6, 'selects and reports the revealed passage', JSON.stringify(sel.selection));
  const sec = await bridge('section');
  check(sec.ok && sec.title === 'Method', 'finds the section around the cursor', JSON.stringify(sec));

  // ---------- Reviewer comments ----------
  await click('#btn-add-comments');
  await ui(`document.getElementById('import-text').value = 'Reviewer 1: ...'; document.getElementById('import-form').requestSubmit(); true`);
  await until(() => ui(`document.querySelectorAll('#comment-list .comment').length === 3`), 'comments imported');
  const order = await ui(`[...document.querySelectorAll('#comment-list .comment')].map((c) => c.dataset.id)`);
  check(JSON.stringify(order) === '["R1.1","R1.2","R2.1"]', 'lists comments in paper order (\\input file first, whole-paper last)', JSON.stringify(order));

  // ---------- Polish: applies small fixes at once, refuses citation change ----------
  await click('#comment-list .comment[data-id="R1.1"]');
  await sendChat('polish', 'Fix the grammar.');
  await until(() => ui(`${lastMsg('.summary-line')}.length === 1`), 'polish summary');
  await until(() => docs['sections/intro.tex'].includes('The results show that our method works well~\\cite{a}'), 'polish fix saved by Overleaf', 5000).catch(() => {});
  check(docs['sections/intro.tex'].includes('The results show that our method works well~\\cite{a}'), 'Polish applies a grammar fix in Overleaf right away', docs['sections/intro.tex']);
  const rejected = await ui(`[...${lastMsg('.status.rejected')}].map((s) => s.textContent)`);
  check(rejected.length === 1 && /citation/.test(rejected[0]), 'Polish refuses the edit that changes a citation', JSON.stringify(rejected));
  check(!docs['sections/intro.tex'].includes('\\cite{b}'), 'the refused edit never reaches Overleaf');
  const logged = await until(() => ui(`document.querySelector('.comment[data-id="R1.1"] .c-actions')?.textContent.includes('1 edit applied')`), 'change logged on comment', 3000).catch(() => false);
  check(logged, 'records the applied edit against comment R1.1');
  const firstPrompt = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse).pop();
  check(firstPrompt.prompt.startsWith('[Mode: Polish') && firstPrompt.prompt.includes('Reviewer comment R1.1'), 'sends the mode rules and the clicked comment with the message');
  check(firstPrompt.args[firstPrompt.args.indexOf('--tools') + 1] === 'Read,Grep,Glob', 'Claude only gets read-only tools');
  check(!firstPrompt.args.includes('--allowedTools') && firstPrompt.args[firstPrompt.args.indexOf('--permission-mode') + 1] === 'dontAsk', 'Claude cannot read outside the paper and the reviews');
  check(firstPrompt.args[firstPrompt.args.indexOf('--setting-sources') + 1] === 'user', 'Claude Code settings inside an Overleaf project are ignored');

  // ---------- Guided: one approved step at a time ----------
  await sendChat('guided', 'Address R1.2.');
  check(await ui(`${lastMsg('.edit-card')}.length === 2`), 'Guided shows each step as a card');
  check(await ui(`${lastMsg('.edit-card')}[1].classList.contains('locked') && !${lastMsg('.edit-card')}[1].querySelector('[data-act="approve"]')`), 'step 2 is locked until step 1 is decided');
  check(docs['main.tex'].includes('a  approach'), 'nothing is applied before approval');
  await ui(`${lastMsg('.edit-card')}[0].querySelector('[data-act="approve"]').click(); true`);
  await until(() => docs['main.tex'].includes('We propose an approach'), 'step 1 applied');
  check(!docs['main.tex'].includes('for the problem.'), 'approving step 1 applies only step 1');
  await until(() => ui(`!!${lastMsg('.edit-card')}[1].querySelector('[data-act="approve"]')`), 'step 2 unlocked');
  await ui(`${lastMsg('.edit-card')}[1].querySelector('[data-act="approve"]').click(); true`);
  await until(() => docs['main.tex'].includes('We propose an approach for the problem.'), 'step 2 applied');
  check(true, 'approving step 2 applies it');
  await until(() => ui(`!!${lastMsg('.edit-card')}[1].querySelector('[data-act="undo"]')`), 'undo button');
  await ui(`${lastMsg('.edit-card')}[1].querySelector('[data-act="undo"]').click(); true`);
  await until(() => docs['main.tex'].includes('for the the problem.'), 'undo').catch(() => {});
  check(docs['main.tex'].includes('We propose an approach for the the problem.'), 'Undo reverses just that step', docs['main.tex']);

  // ---------- Recommend: suggestions only ----------
  await sendChat('recommend', 'What else?');
  check(await ui(`${lastMsg('.edit-card')}.length === 1`), 'Recommend shows the suggestion');
  check(await ui(`${lastMsg('[data-act="apply"], [data-act="approve"]')}.length === 0`), 'Recommend has no way to apply anything');
  check(!docs['sections/intro.tex'].includes('but is limited'), 'Recommend leaves the paper untouched');
  const prompts = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  const recPrompt = prompts.pop().prompt;
  check(recPrompt.includes('[Since your last reply]') && recPrompt.includes('undid'), 'tells Claude what was approved and undone since its last reply');

  // ---------- Persistence ----------
  const chatFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'projects', PROJECT, 'chat.json'), 'utf8'));
  const guided = chatFile.messages.find((m) => m.role === 'assistant' && m.mode === 'guided');
  check(guided?.edits?.[0]?.status === 'applied' && guided?.edits?.[1]?.status === 'undone', 'remembers what happened to each step', JSON.stringify(guided?.edits));
  const snapNow = fs.readFileSync(path.join(snapshot, 'main.tex'), 'utf8');
  check(snapNow === docs['main.tex'], "keeps Claude's copy in step with applied edits");

  // ---------- Draft mode: revision plan, Write mode, separate chat ----------
  const reviewChatCount = chatFile.messages.length;
  await click('#workspace-select button[data-ws="draft"]');
  await until(() => ui(`document.getElementById('list-title').textContent === 'Revision plan'`), 'draft workspace');
  check(await ui(`document.querySelectorAll('.msg-wrap').length === 0 && document.querySelectorAll('#comment-list .comment').length === 0`), 'Draft starts with its own empty chat and plan');
  check(await ui(`!document.querySelector('#mode-select button[data-mode="write"]').classList.contains('hidden')`), 'Draft offers Write mode');
  await click('#btn-add-comments');
  await ui(`document.getElementById('import-form').requestSubmit(); true`);
  await until(() => ui(`document.querySelectorAll('#comment-list .comment').length === 3`), 'plan made');
  const taskOrder = await ui(`[...document.querySelectorAll('#comment-list .comment')].map((c) => c.dataset.id)`);
  check(JSON.stringify(taskOrder) === '["T2","T1","T3"]', 'Claude suggests a plan with an empty box; tasks are listed in paper order', JSON.stringify(taskOrder));
  const planPrompt = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse).pop().prompt;
  check(planPrompt.includes('propose a revision plan'), 'asks Claude to read the draft and propose a plan');

  await click('#comment-list .comment[data-id="T2"]');
  const mainBefore = docs['main.tex'];
  const introBefore = docs['sections/intro.tex'];
  await sendChat('write', 'Draft text for this.');
  check(await ui(`${lastMsg('.edit-card')}.length === 2`), 'Write shows each drafted passage as a card');
  check(docs['main.tex'] === mainBefore && docs['sections/intro.tex'] === introBefore, 'Write applies nothing until you press Apply');
  const writeCall = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse).pop();
  const sys = writeCall.args[writeCall.args.indexOf('--append-system-prompt') + 1];
  check(/Draft mode/.test(sys) && writeCall.prompt.startsWith('[Mode: Write') && writeCall.prompt.includes('Revision task T2'), 'Draft uses its own system prompt and sends the clicked task', writeCall.prompt.slice(0, 200));
  check(!writeCall.args.includes('--resume'), 'Draft does not resume the Review conversation');
  // Apply passage 2 before passage 1: any order is allowed.
  await ui(`${lastMsg('.edit-card')}[1].querySelector('[data-act="apply"]').click(); true`);
  await until(() => docs['sections/intro.tex'].includes('none of it handles noisy data'), 'passage 2 applied');
  check(docs['main.tex'] === mainBefore, 'applying one passage leaves the others alone');
  const taskLogged = await until(() => ui(`document.querySelector('.comment[data-id="T2"] .c-actions')?.textContent.includes('1 edit applied')`), 'change logged on task', 3000).catch(() => false);
  check(taskLogged, 'records the applied passage against task T2');
  await ui(`${lastMsg('.edit-card')}[0].querySelector('[data-act="edit"]').click(); true`);
  await until(() => ui(`!!${lastMsg('.edit-card')}[0].querySelector('textarea[data-role="replace"]')`), 'edit box');
  await ui(`${lastMsg('.edit-card')}[0].querySelector('textarea[data-role="replace"]').value = 'We propose an approach that learns from a few examples.'; ${lastMsg('.edit-card')}[0].querySelector('[data-act="apply"]').click(); true`);
  await until(() => docs['main.tex'].includes('learns from a few examples.'), 'edited passage applied');
  check(!docs['main.tex'].includes('two stages'), 'applies the text as you edited it');

  let draftChat = JSON.parse(fs.readFileSync(path.join(dataDir, 'projects', PROJECT, 'chat-draft.json'), 'utf8'));
  const reviewChat = JSON.parse(fs.readFileSync(path.join(dataDir, 'projects', PROJECT, 'chat.json'), 'utf8'));
  check(draftChat.messages.length === 2 && reviewChat.messages.length === reviewChatCount, 'keeps the Draft chat separate from the Review chat');

  // ---------- Draft: Claude proposes revision points; add them to the plan ----------
  await ui(`document.querySelector('#quick-actions [data-quick="find-tasks"]').click(); true`);
  await until(() => ui(`document.getElementById('chat-send').textContent === 'Send' && ${lastMsg('.task-card')}.length === 3`), 'task cards');
  const findCall = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse).pop();
  check(findCall.prompt.includes('[Revision plan]') && findCall.prompt.includes('T1 (content)'), 'asks for task blocks and lists the existing plan so Claude does not repeat it');
  check(await ui(`document.querySelectorAll('#comment-list .comment').length === 3`), 'proposed tasks are not added until you choose');
  await ui(`${lastMsg('.task-card')}[0].querySelector('[data-act="add-task"]').click(); true`);
  await until(() => ui(`!!document.querySelector('#comment-list .comment[data-id="T4"]')`), 'task T4 added');
  check(await ui(`${lastMsg('.task-card')}[0].textContent.includes('Added to the plan as T4')`), 'Add to plan adds one task and says where it went');
  await ui(`${lastMsg('[data-act="add-all-tasks"]')}[0].click(); true`);
  await until(() => ui(`document.querySelectorAll('#comment-list .comment').length === 6`), 'all tasks added');
  check(await ui(`${lastMsg('[data-act="add-task"]')}.length === 0`), 'Add all adds the rest, without adding T4 twice');
  draftChat = JSON.parse(fs.readFileSync(path.join(dataDir, 'projects', PROJECT, 'chat-draft.json'), 'utf8'));
  check(Object.keys(draftChat.messages.pop().tasks || {}).length === 3, 'remembers which proposed tasks were added');

  // ---------- Filter by type ----------
  await ui(`{ const k = document.getElementById('kind-filter'); k.value = 'clarity'; k.dispatchEvent(new Event('change')); } true`);
  const clarity = await ui(`[...document.querySelectorAll('#comment-list .comment')].map((c) => c.dataset.id)`);
  check(JSON.stringify(clarity) === '["T2","T4"]', 'the type dropdown shows only that type', JSON.stringify(clarity));
  check(await ui(`[...document.getElementById('kind-filter').options].find((o) => o.value === 'clarity').textContent === 'Clarity (2)'`), 'the dropdown counts each type');

  // ---------- Remove: one, Claude's suggestions, and the filtered ones ----------
  await ui(`document.querySelector('.comment[data-id="T4"] [data-action="delete"]').click(); true`);
  await ui(`document.querySelector('.comment[data-id="T4"] [data-action="delete"]').click(); true`);
  await until(() => ui(`!document.querySelector('.comment[data-id="T4"]')`), 'T4 removed');
  check(true, 'Remove takes one task off the list (two clicks)');
  await ui(`{ const k = document.getElementById('kind-filter'); k.value = 'all'; k.dispatchEvent(new Event('change')); } true`);
  await click('#btn-add-comments');
  await ui(`document.getElementById('import-text').value = 'My own note'; document.getElementById('import-single').click(); true`);
  await until(() => ui(`document.querySelectorAll('#comment-list .comment').length === 6`), 'own task added');
  await click('#btn-clear');
  const label = await ui(`document.querySelector('#clear-menu [data-clear="claude"]').textContent`);
  check(label.includes('(5 tasks)'), "Clear counts Claude's suggestions (the plan and the chat's), not your own", label);
  await click('#clear-menu [data-clear="claude"]');
  await click('#clear-menu [data-clear="claude"]');
  await until(() => ui(`document.querySelectorAll('#comment-list .comment').length === 1`), 'suggestions removed');
  check(await ui(`document.querySelector('#comment-list .comment .c-text').textContent === 'My own note'`), "removing Claude's suggestions keeps the tasks you wrote");
  check(await ui(`!${lastMsg('.task-card')}[1].querySelector('.status').textContent.includes('Added') && !!${lastMsg('[data-act="add-task"]')}.length`), 'a removed task can be added again from the chat');
  await click('#btn-clear');
  await click('#clear-menu [data-clear="all"]');
  await click('#clear-menu [data-clear="all"]');
  await until(() => ui(`document.querySelectorAll('#comment-list .comment').length === 0`), 'all removed');
  check(true, 'Clear removes every task');

  // ---------- Structure view ----------
  const paras = () => ui(`[...document.querySelectorAll('#structure-view .para')].map((g) => g.dataset.topic)`);
  const heads = () => ui(`[...document.querySelectorAll('#structure-view .head')].map((t) => t.textContent)`);
  await click('#view-select button[data-view="split"]');
  await until(async () => (await heads()).length === 2, 'structure drawn');
  check(JSON.stringify((await heads()).sort()) === '["1 Introduction","2 Method"]', 'Split draws the sections, numbered as in the paper', JSON.stringify(await heads()));
  const parasBefore = (await paras()).length;
  const callsBefore = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
  await bridge('openFile', { path: 'main.tex' });
  await bridge('replace', { path: 'main.tex', find: '\\end{document}', replace: '\\section{Results}\nPrior work struggles with noisy data. Ours does not.\n\\section{Outlook}\n\\end{document}' });
  await until(async () => (await heads()).includes('3 Results'), 'structure follows typing', 6000);
  check((await paras()).length === parasBefore + 1 && (await heads()).includes('4 Outlook'), 'new sections and paragraphs appear as they are typed, without pressing Sync');
  check(await ui(`document.querySelectorAll('#structure-view .empty[data-empty]').length === 1`), 'a section with no text yet is drawn as a hollow circle');
  check(fs.readFileSync(logFile, 'utf8').trim().split('\n').length === callsBefore, 'redrawing does not call Claude');
  check((await paras()).every((t) => t === 'other'), 'paragraphs are gray until topics are named');
  await click('#structure-find');
  await until(async () => (await paras()).some((t) => t !== 'other'), 'topics colored');
  const colored = await paras();
  check(colored.at(-1) === '0' && colored.includes('1'), 'colors paragraphs by the topics Claude named', JSON.stringify(colored));
  check(await ui(`document.querySelector('#structure-legend .topic-key').textContent.startsWith('Prior work (')`), 'the legend names each topic and counts its paragraphs');
  await bridge('replace', { path: 'main.tex', find: 'Prior work struggles with noisy data. Ours does not.', replace: 'Our approach needs few examples.' });
  await until(async () => (await paras()).at(-1) === '1', 'topic follows typing', 6000);
  check(true, 'a paragraph changes color when its text changes topic');
  await click('#view-select button[data-view="structure"]');
  await ui(`[...document.querySelectorAll('#structure-view .para')][0].dispatchEvent(new MouseEvent('click', { bubbles: true })); true`);
  await until(async () => (await bridge('status')).path === 'sections/intro.tex' && (await bridge('status')).selection?.text.startsWith('The results show'), 'paragraph opened in Overleaf');
  check(await ui(`document.getElementById('left').classList.contains('view-split')`), 'clicking a paragraph selects it in Overleaf, with the structure still in view');
  await until(() => ui(`document.querySelector('#structure-view .para.here')?.dataset.p === '0'`), 'cursor paragraph', 5000);
  check(true, 'rings the paragraph the cursor is in');

  // Moving around: real wheel and mouse input, checked by where a paragraph ends up on screen.
  const spot = () => ui(`(() => { const b = document.querySelector('#structure-view .para[data-p="1"] .dot').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, size: b.width }; })()`);
  const pane = await ui(`(() => { const b = document.getElementById('structure-view').getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; })()`);
  const near = (a, b, by = 1.5) => Math.abs(a - b) <= by;
  const input = async (e) => { win.webContents.sendInputEvent(e); await sleep(120); };
  const settled = async () => { await sleep(200); return spot(); };
  await click('#structure-fit');
  const start = await settled();
  await input({ type: 'mouseWheel', x: Math.round(start.x), y: Math.round(start.y), deltaX: -40, deltaY: -30, canScroll: true });
  const scrolled = await settled();
  check(!near(scrolled.x, start.x) && !near(scrolled.y, start.y) && near(scrolled.size, start.size, 0.1), 'scrolling moves the drawing both ways, even when it all fits', JSON.stringify({ start, scrolled }));
  for (let i = 0; i < 5; i++) await input({ type: 'mouseWheel', x: Math.round(scrolled.x), y: Math.round(scrolled.y), deltaX: 0, deltaY: 30, modifiers: ['control'], canScroll: true });
  const zoomed = await settled();
  check(zoomed.size > scrolled.size * 1.5 && near(zoomed.x, scrolled.x, 4) && near(zoomed.y, scrolled.y, 4), 'zooming keeps the point under the cursor in place', JSON.stringify({ scrolled, zoomed }));
  const from = { x: Math.round(zoomed.x), y: Math.round(zoomed.y) };
  const clicksBefore = (await bridge('status')).selection?.text;
  await input({ type: 'mouseDown', ...from, button: 'left', clickCount: 1 });
  await input({ type: 'mouseMove', x: from.x + 30, y: from.y + 20, button: 'left', modifiers: ['leftButtonDown'] });
  await input({ type: 'mouseMove', x: from.x + 60, y: from.y + 45, button: 'left', modifiers: ['leftButtonDown'] });
  await input({ type: 'mouseUp', x: from.x + 60, y: from.y + 45, button: 'left', clickCount: 1 });
  const dragged = await settled();
  check(near(dragged.x, zoomed.x + 60) && near(dragged.y, zoomed.y + 45), 'dragging moves the drawing with the mouse', JSON.stringify({ zoomed, dragged }));
  check((await bridge('status')).selection?.text === clicksBefore && !(await ui(`document.getElementById('layout').classList.contains('panning')`)), 'a drag that starts on a paragraph does not open it');
  await bridge('replace', { path: 'main.tex', find: '\\end{document}', replace: '\\section{Extra}\n\\end{document}' });
  await until(async () => (await heads()).includes('5 Extra'), 'redrawn with another section', 6000);
  const redrawn = await settled();
  check(near(redrawn.x, dragged.x, 3) && near(redrawn.size, dragged.size, 3), 'the view stays put when the drawing is redrawn', JSON.stringify({ dragged, redrawn }));
  const corner = () => ui(`document.querySelector('#structure-view svg').getAttribute('viewBox')`);
  let seen;
  for (let i = 0; i < 30 && seen !== (seen = await corner()); i++) await input({ type: 'mouseWheel', x: from.x, y: from.y, deltaX: -900, deltaY: -900, canScroll: true });
  const inSight = await ui(`(() => { const b = document.querySelector('#structure-view svg > g').getBoundingClientRect(); return { right: b.right, bottom: b.bottom }; })()`);
  check(inSight.right > pane.x && inSight.bottom > pane.y && inSight.right < pane.x + pane.w, 'the drawing cannot be lost off the edge', JSON.stringify({ inSight, pane }));
  await click('#structure-fit');
  const refit = await settled();
  check(near(refit.x, start.x, 3) && refit.x > pane.x && refit.x < pane.x + pane.w, 'Fit goes back to the start', JSON.stringify({ start, refit }));

  await click('#structure-edit');
  await ui(`document.querySelector('#topic-form .topic-row input').value = 'Background'; document.getElementById('topic-form').requestSubmit(); true`);
  await until(() => ui(`document.querySelector('#structure-legend .topic-key')?.textContent.startsWith('Background (')`), 'topic renamed');
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'projects', PROJECT, 'state.json'), 'utf8')).structure.topics[0].name === 'Background', 'topics can be edited, and are remembered per project');
  const image = await ui(`import('./structure.js').then((m) => m.exportFigure()).then((r) => ({ svg: r.svg.slice(0, 4), png: r.png.slice(0, 8), size: r.png.length }))`);
  check(image.svg === '<svg' && image.png === 'iVBORw0K' && image.size > 10000, 'makes an image of the figure to export', JSON.stringify(image));
  await click('#view-select button[data-view="overleaf"]');

  await click('#workspace-select button[data-ws="review"]');
  await until(() => ui(`document.getElementById('list-title').textContent === 'Reviewer comments'`), 'back to review');
  const back = await ui(`({ msgs: document.querySelectorAll('.msg-wrap').length, write: document.querySelector('#mode-select button[data-mode="write"]').classList.contains('hidden') })`);
  check(back.msgs === reviewChatCount / 2 && back.write, 'switching back to Review brings back its chat and hides Write', JSON.stringify(back));
  const savedState = JSON.parse(fs.readFileSync(path.join(dataDir, 'projects', PROJECT, 'state.json'), 'utf8'));
  check(savedState.workspace === 'review' && savedState.tasks.length === 0 && savedState.comments.length === 3, 'remembers the workspace, plan and comments per project');
} catch (err) {
  failures++;
  console.log(`✘ ${err.message}`);
}

if (process.env.E2E_SCREENSHOT) {
  win.setSize(1600, 950);
  await sleep(500);
  fs.writeFileSync(process.env.E2E_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll end-to-end checks passed');
server.close();
// Electron may still be writing here, which can make the delete fail. Exit either way.
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the system to clear */ }
app.exit(failures ? 1 : 0);
}
