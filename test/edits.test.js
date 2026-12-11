import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { splitMessage, parseEdits, parseTasks, checkPolish, wordDiff, findMatches } from '../lib/edits.js';
import { extractSnapshot, readingOrder, paperPosition, locate } from '../lib/paper.js';
import { letterLatex, letterMarkdown, revisionLogMarkdown } from '../lib/letter.js';

const block = (file, find, replace, extra = '') => `\`\`\`edit\nfile: ${file}\n${extra}--- find\n${find}\n--- replace\n${replace}\n\`\`\``;

test('splits a message into prose and edit blocks', () => {
  const text = `Two fixes.\n\n${block('intro.tex', 'The results shows', 'The results show', 'comment: R1.2\nwhy: agreement\n')}\n\nAnd:\n\n${block('./sec/methods.tex', 'a  example', 'an example')}\nDone.`;
  const segs = splitMessage(text);
  assert.deepEqual(segs.map((s) => s.type), ['md', 'edit', 'md', 'edit', 'md']);
  const [a, b] = parseEdits(text);
  assert.equal(a.file, 'intro.tex');
  assert.equal(a.comment, 'R1.2');
  assert.equal(a.why, 'agreement');
  assert.equal(a.find, 'The results shows');
  assert.equal(a.replace, 'The results show');
  assert.equal(b.file, 'sec/methods.tex');
  assert.equal(b.error, null);
});

test('keeps multi-line find and replace text exactly, including LaTeX', () => {
  const find = 'We fit the model~\\cite{smith2020}.\nThis are robust.';
  const replace = 'We fit the model~\\cite{smith2020}.\nThese are robust.';
  const [e] = parseEdits(block('a.tex', find, replace));
  assert.equal(e.find, find);
  assert.equal(e.replace, replace);
});

test('an unfinished block is reported as incomplete while streaming', () => {
  const segs = splitMessage('Here:\n```edit\nfile: a.tex\n--- find\nhalf');
  assert.equal(segs[1].type, 'edit');
  assert.equal(segs[1].complete, false);
  assert.equal(parseEdits('Here:\n```edit\nfile: a.tex\n--- find\nhalf').length, 0);
});

test('malformed edits carry an error', () => {
  assert.match(parseEdits('```edit\n--- find\nx\n--- replace\ny\n```')[0].error, /which file/);
  assert.match(parseEdits('```edit\nfile: a.tex\n--- find\nsame\n--- replace\nsame\n```')[0].error, /does not change/);
});

test('task blocks are parsed and numbered apart from edit blocks', () => {
  const task = '```task\nkind: Clarity\nsummary: Define the noise model\nfile: ./main.tex\nsection: Method\nquote: "We propose a  approach"\n---\nSay what noise the method assumes\nbefore using it.\n```';
  const text = `Two points.\n\n${task}\n\n${block('a.tex', 'x', 'y')}\n\n\`\`\`task\nkind: nonsense\n---\nAdd a conclusion.\n\`\`\``;
  const segs = splitMessage(text);
  assert.deepEqual(segs.map((s) => `${s.type}${s.index ?? ''}`), ['md', 'task0', 'md', 'edit0', 'md', 'task1']);
  const [a, b] = parseTasks(text);
  assert.equal(a.kind, 'clarity');
  assert.equal(a.summary, 'Define the noise model');
  assert.equal(a.file, 'main.tex');
  assert.equal(a.quote, 'We propose a  approach');
  assert.equal(a.text, 'Say what noise the method assumes\nbefore using it.');
  assert.equal(b.kind, 'other');
  assert.equal(b.text, 'Add a conclusion.');
  assert.equal(parseEdits(text).length, 1);
  assert.match(parseTasks('```task\nkind: style\n---\n\n```')[0].error, /empty/);
  assert.equal(splitMessage('```task\nkind: style\nsumm').pop().complete, false);
});

test('ordinary code fences are left as prose', () => {
  const segs = splitMessage('```latex\n\\section{A}\n```');
  assert.deepEqual(segs.map((s) => s.type), ['md']);
});

test('Polish accepts small grammar fixes', () => {
  const ok = (find, replace) => checkPolish({ find, replace, error: null }).ok;
  assert.ok(ok('The results shows that the method work well.', 'The results show that the method works well.'));
  assert.ok(ok('as shown in \\cite{a}', 'as shown in~\\cite{a}'));
  assert.ok(ok('We use a  approach with $n=3$ samples.', 'We use an approach with $n=3$ samples.'));
  assert.ok(ok('the the model', 'the model'));
});

test('Polish refuses edits to math, citations, references, labels and numbers', () => {
  const why = (find, replace) => checkPolish({ find, replace, error: null });
  assert.equal(why('see \\cite{a}', 'see \\cite{b}').ok, false);
  assert.equal(why('in Eq.~\\eqref{eq:1}', 'in Eq.~\\eqref{eq:2}').ok, false);
  assert.equal(why('where $x = 1$', 'where $x = 2$').ok, false);
  assert.equal(why('accuracy of 91.2%', 'accuracy of 92.1%').ok, false);
  assert.equal(why('\\label{sec:a} text', 'text').ok, false);
  assert.match(why('see \\cite{a}', 'see').reason, /citation/);
});

test('Polish refuses rewrites', () => {
  const find = 'In this paper we study the effect of temperature on the growth rate of yeast.';
  const replace = 'Here, we investigate how temperature influences how quickly yeast cultures grow over time.';
  const r = checkPolish({ find, replace, error: null });
  assert.equal(r.ok, false);
  assert.match(r.reason, /Rewrites too much/);
});

test('word diff reconstructs both sides', () => {
  const before = 'The results shows that it work.';
  const after = 'The results show that it works.';
  const parts = wordDiff(before, after);
  assert.equal(parts.filter((p) => p.op !== '+').map((p) => p.text).join(''), before);
  assert.equal(parts.filter((p) => p.op !== '-').map((p) => p.text).join(''), after);
  assert.ok(parts.some((p) => p.op === '-' && p.text.includes('shows')));
});

test('finds text exactly, or ignoring differences in whitespace', () => {
  const text = 'We fit the\nmodel to data.\nWe fit it again.';
  assert.deepEqual(findMatches(text, 'model to data'), [{ from: 11, to: 24 }]);
  assert.equal(findMatches(text, 'fit the model').length, 1);
  assert.equal(findMatches(text, 'We fit').length, 2);
  assert.equal(findMatches(text, 'not here').length, 0);
  assert.equal(findMatches(text, 'a (b) [c] $d$ \\e').length, 0); // regex characters are safe
});

test('snapshot extraction and reading order across \\input files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paper-review-'));
  try {
    const zip = zipSync({
      'main.tex': strToU8('\\documentclass{article}\n\\begin{document}\nIntro text.\n\\input{sections/methods}\n% \\input{old}\n\\include{results.tex}\n\\end{document}\n'),
      'sections/methods.tex': strToU8('Methods text here.\n'),
      'results.tex': strToU8('Results text here.\n'),
      'appendix.tex': strToU8('Never included.\n'),
      'fig/plot.png': new Uint8Array([1, 2, 3]),
      '../escape.tex': strToU8('nope'),
    });
    await fs.writeFile(path.join(dir, 'stale.tex'), 'removed in Overleaf');
    const files = await extractSnapshot(zip, dir);
    assert.deepEqual(files, ['appendix.tex', 'fig/plot.png', 'main.tex', 'results.tex', 'sections/methods.tex']);
    await assert.rejects(fs.access(path.join(dir, 'stale.tex')));
    await assert.rejects(fs.access(path.join(dir, '..', 'escape.tex')));

    const order = await readingOrder(dir, files);
    assert.equal(order.main, 'main.tex');
    const at = (file, quote) => paperPosition(order, file, locate(awaitText[file], quote));
    const awaitText = {};
    for (const f of ['main.tex', 'sections/methods.tex', 'results.tex', 'appendix.tex']) awaitText[f] = await fs.readFile(path.join(dir, f), 'utf8');
    const intro = at('main.tex', 'Intro text');
    const methods = at('sections/methods.tex', 'Methods text');
    const results = at('results.tex', 'Results text');
    const end = at('main.tex', '\\end{document}');
    const appendix = at('appendix.tex', 'Never included');
    assert.ok(intro < methods && methods < results && results < end && end < appendix, JSON.stringify({ intro, methods, results, end, appendix }));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('response letter escapes reviewer text for LaTeX and keeps replies', () => {
  const items = [
    { id: 'R1.1', reviewer: 'Reviewer 1', text: 'Results at 50% & p_value #3 are {unclear}.', response: 'We clarified this in Section~3.', status: 'done' },
    { id: 'R2.1', reviewer: 'Reviewer 2', text: 'Cite more work.', response: '', status: 'wontfix' },
  ];
  const tex = letterLatex('My Paper', items);
  assert.match(tex, /Results at 50\\% \\& p\\_value \\#3 are \\\{unclear\\\}\./);
  assert.match(tex, /We clarified this in Section~3\./);
  assert.match(tex, /No change made\./);
  assert.match(tex, /\\subsection\*\{Reviewer 2\}/);
  const md = letterMarkdown('My Paper', items);
  assert.match(md, /> Cite more work\./);
});

test('a "task:" line (Draft mode) names the item an edit is for, like "comment:"', () => {
  const [e] = parseEdits(block('a.tex', 'old text', 'new text', 'task: T4\nwhy: clarity\n'));
  assert.equal(e.comment, 'T4');
  assert.equal(e.why, 'clarity');
});

test('the revision log groups tasks by status with notes and applied edits', () => {
  const md = revisionLogMarkdown('My Paper', [
    { id: 'T1', summary: 'Add limitations', text: 'Add a limitations paragraph.', status: 'done', response: 'Added to Discussion.', changes: [{ why: 'New paragraph', file: 'disc.tex' }], location: { section: 'Discussion' } },
    { id: 'T2', summary: 'Tighten intro', text: 'Tighten intro', status: 'open', changes: [] },
    { id: 'T3', summary: 'Cut appendix B', text: 'Cut it.', status: 'wontfix', changes: [] },
  ]);
  assert.match(md, /^# Revisions: My Paper/);
  assert.ok(md.indexOf('## Done') < md.indexOf('## Still to do') && md.indexOf('## Still to do') < md.indexOf('## Dropped'));
  assert.match(md, /\*\*T1 · Add limitations\*\* \(Discussion\)/);
  assert.match(md, /_Notes:_ Added to Discussion\./);
  assert.match(md, /_1 edit applied:_ New paragraph/);
  assert.ok(!md.includes('Tighten intro\n  Tighten intro'), 'does not repeat a text that equals the summary');
});
