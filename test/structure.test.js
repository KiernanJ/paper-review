import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildStructure, splitSentences, stem, cleanTopics } from '../lib/structure.js';
import { renderStructure, MAX_TOPICS } from '../lib/structure-svg.js';

const build = (files, opts) => buildStructure(new Map(Object.entries(typeof files === 'string' ? { 'main.tex': files } : files)), opts);
const doc = (body) => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
const outline = (s) => s.sections.map((x) => [x.number, x.title, s.paragraphs.filter((p) => p.section === x.index).length]);

test('numbers sections as LaTeX does, following \\input, and leaves unused files out', () => {
  const s = build({
    'main.tex': doc('\\section{Introduction}\\label{sec:i}\n\\input{sec/intro}\n\\section{Method}\n\\subsection{Data}\nWe gather many data points.\n\\section*{Thanks}\nWe thank our many colleagues.\n\\appendix\n\\section{Proofs}\n\\subsection{Lemma}\nThe proof is short here.'),
    'sec/intro.tex': 'First paragraph goes here.\n\nSecond paragraph goes here.',
    'old.tex': '\\section{Old}\nThis file is never included.',
  });
  assert.deepEqual(outline(s), [['1', 'Introduction', 2], ['2', 'Method', 0], ['2.1', 'Data', 1], ['', 'Thanks', 1], ['A', 'Proofs', 0], ['A.1', 'Lemma', 1]]);
  assert.equal(s.paragraphs[1].file, 'sec/intro.tex');
  assert.equal(s.paragraphs[1].fromLine, 3);
  assert.equal(s.paragraphs[1].quote, 'Second paragraph goes here.');
});

test('comments, floats and equations do not split or make paragraphs', () => {
  const s = build(doc('\\section{A}\nWe start here % a note\n% another note\nand go on with\n\\begin{equation}\n\nx = 1.\n\\end{equation}\nThen we stop.\n\n\\begin{figure}\n\\caption{Not a paragraph at all.}\n\\end{figure}\n\n% \\section{Hidden}\nLast one goes here.'));
  assert.deepEqual(outline(s), [['1', 'A', 2]]);
  assert.deepEqual(s.paragraphs[0].sentences.map((x) => x.text), ['We start here and go on with ….', 'Then we stop.']);
});

test('a list belongs to its paragraph, one sentence per item', () => {
  const s = build(doc('\\section{A}\nWe make two points:\n\\begin{itemize}\n\\item models are fast\n\n\\item models are small\n\\end{itemize}'));
  assert.equal(s.paragraphs.length, 1);
  assert.equal(s.paragraphs[0].sentences.length, 3);
});

test('finds the abstract, and skips the title block and keywords', () => {
  const s = build('\\documentclass{article}\n\\title{On \\emph{Twins}: 50\\% More}\n\\begin{document}\n\\author{Some One of Somewhere}\n\\maketitle\n\\begin{abstract}\nWe study twins in detail.\n\\end{abstract}\n\\textbf{Keywords:} twins, models, data\n\n\\section{Intro}\nTwins are very useful.\n\\end{document}');
  assert.equal(s.title, 'On Twins: 50% More');
  assert.deepEqual(outline(s), [['', 'Abstract', 1], ['1', 'Intro', 1]]);
});

test('a half-typed draft still draws', () => {
  for (const tail of ['\\section{Res', '\\begin{equation} x = ', 'cost is $5 and', '\\textbf{bold', '\\cite{', '\\', '\\begin{itemize}\\item one two three']) {
    const s = build(doc(`\\section{A}\nA full paragraph sits here.\n\n${tail}`));
    assert.equal(s.paragraphs[0].quote, 'A full paragraph sits here.', tail);
    renderStructure(s);
  }
  assert.deepEqual(build('').paragraphs, []);
  renderStructure(build(''));
});

test('tells an empty section from one with only a figure', () => {
  const s = build(doc('\\section{A}\n\\section{B}\n\\begin{figure}x\\end{figure}\n\\section{C}\n% \\begin{figure}'));
  assert.deepEqual(s.sections.map((x) => x.hasOther), [false, true, false]);
});

test('splits sentences without tripping on abbreviations and numbers', () => {
  assert.equal(splitSentences('We follow Smith et al. They use Fig. 2, e.g. A and B. It costs 3.5 units. Why? "Because."').length, 4);
  assert.equal(splitSentences('As Fig. A shows, cf. Smith, it holds.').length, 1);
});

test('stems related words alike', () => {
  for (const [a, b] of [['models', 'modeling'], ['studies', 'study'], ['optimized', 'optimize'], ['planning', 'plans'], ['optimization', 'optimize'], ['class', 'classes']]) assert.equal(stem(a), stem(b), `${a} ~ ${b}`);
});

const linked = doc('\\section{One}\nElectrolyzer degradation limits stack lifetime.\n\n\\section{Two}\\label{sec:two}\nWeather patterns differ between coastal cities.\n\n\\section{Three}\nStack lifetime falls with electrolyzer degradation, as Section~\\ref{sec:two} says.');

test('links paragraphs that share wording, and follows \\ref', () => {
  const s = build(linked);
  const wording = s.links.filter((l) => l.type === 'wording');
  assert.deepEqual(wording.map((l) => [l.from, l.to]), [[0, 2]]);
  assert.ok(wording[0].words.length);
  assert.deepEqual(s.links.filter((l) => l.type === 'reference').map((l) => [l.from, l.toSection]), [[2, 1]]);
});

test('colors by keyword, and leaves the rest as other', () => {
  const s = build(linked, { topics: [{ name: 'Wear', keywords: ['degradation', 'stack lifetimes'] }] });
  assert.deepEqual(s.paragraphs.map((p) => p.topic), [0, null, 0]);
});

test('tidies topics', () => {
  const t = cleanTopics([{ name: ' A ', keywords: ['x', 'X', ' ', 'y'] }, { name: '' }, ...Array.from({ length: 9 }, (_, i) => ({ name: `T${i}` }))]);
  assert.deepEqual(t[0], { name: 'A', keywords: ['x', 'y'] });
  assert.equal(t.length, MAX_TOPICS);
  assert.deepEqual(cleanTopics(undefined), []);
});

test('the drawing has every paragraph and link, with text escaped', () => {
  const s = build(linked.replace('{One}', '{One <script>\\& "two"}'));
  const { svg, width, height } = renderStructure(s, { frame: { title: '<b>', message: 'm' } });
  assert.equal(svg.match(/class="para"/g).length, 3);
  assert.equal(svg.match(/class="link /g).length, s.links.length);
  assert.ok(!/<script|<b>/.test(svg));
  assert.ok(!/NaN|undefined/.test(svg) && width > 0 && height > 0);
});
