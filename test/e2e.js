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
fs.rmSync(tmp, { recursive: true, force: true });
app.exit(failures ? 1 : 0);
}
