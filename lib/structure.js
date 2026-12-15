// The paper's structure, read from its .tex source: headings, paragraphs and sentences, the
// topic each one is about, and the links between paragraphs that share wording or
// cross-reference each other. It is all computed locally, so the Structure view can be
// redrawn as you type. Claude's only part is naming the topics and their keywords.
import { orderOf } from './paper.js';
import { MAX_TOPICS } from './structure-svg.js';

// Stand-ins written over LaTeX markup. Text keeps its length, so a position in the cleaned
// text is the same position in the source.
const SKIP = '\u0001'; // removed markup; unlike a space, it never makes a line look blank
const TOKEN = '\u0002'; // something that reads as a word, such as inline math
const ITEM = '\u0003'; // the start of a list item
const JOIN = '\u0004'; // removed from inside a word, such as the accent in Poincar\'e

const MATH_ENVS = 'equation|align|alignat|flalign|gather|multline|eqnarray|displaymath|math|subequations|dmath';
const DROPPED_ENVS = 'figure|table|wrapfigure|wraptable|sidewaysfigure|sidewaystable|SCfigure|tabular|tabularx|tabulary|longtable|algorithm|algorithm2e|algorithmic|lstlisting|verbatim|minted|tikzpicture|thebibliography|keywords?|IEEEkeywords|comment|CCSXML|filecontents|graphicalabstract|highlights|tocentry|nomenclature';
const LIST_ENVS = 'itemize|enumerate|description|compactitem|compactenum|inparaenum';

// Commands whose arguments aren't prose. The number is how many {…} to drop; the rest is text.
const DROP_ARGS = {
  label: 1, input: 1, include: 1, subfile: 1, includegraphics: 1, vspace: 1, hspace: 1, vskip: 0, hskip: 0,
  bibliography: 1, bibliographystyle: 1, addbibresource: 1, url: 1, href: 1, hyperref: 0, footnote: 1, footnotetext: 1, footnotemark: 0,
  caption: 1, captionof: 2, pagestyle: 1, thispagestyle: 1, pagenumbering: 1, setcounter: 2, addtocounter: 2, setlength: 2, addtolength: 2,
  addcontentsline: 3, newcommand: 2, renewcommand: 2, providecommand: 2, DeclareMathOperator: 2, newtheorem: 2, def: 1, todo: 1,
  textcolor: 1, color: 1, colorbox: 1, title: 1, author: 1, date: 1, thanks: 1, affil: 1, affiliation: 1, address: 1, email: 1, ead: 1,
  cortext: 1, corref: 1, fnref: 1, tnotetext: 1, keywords: 1, hypersetup: 1, markboth: 2, markright: 1, part: 1, nocite: 1, resizebox: 2, scalebox: 1,
  ensuremath: 1, SI: 2, si: 1, qty: 2, unit: 1, num: 1, gls: 1, Gls: 1, glspl: 1, ac: 1, acp: 1,
  numberwithin: 2, graphicspath: 1, FloatBarrier: 0, crefalias: 2,
};
// Of those, the ones that stand for a word in the sentence.
const WORDLIKE = new Set(['ensuremath', 'SI', 'si', 'qty', 'unit', 'num', 'gls', 'Gls', 'glspl', 'ac', 'acp']);
// Commands with no visible output, so a sentence can still start right after them.
const INVISIBLE = new Set(('noindent indent centering raggedright small footnotesize scriptsize tiny normalsize large Large LARGE huge Huge bf it em tt sc sf rm bfseries itshape ttfamily scshape sffamily rmfamily upshape mdseries normalfont '
  + 'bigskip medskip smallskip newpage clearpage cleardoublepage pagebreak nopagebreak linebreak newline hfill vfill protect maketitle tableofcontents appendix left right quad qquad ignorespaces sloppy fussy singlespacing doublespacing onehalfspacing linenumbers nolinenumbers balance leavevmode unskip').split(' '));

const fill = (s, first = SKIP) => (s.length ? first + SKIP.repeat(s.length - 1) : '');

// The index just past the bracket that closes the one at `open`, or -1.
function closing(text, open, pair = '{}') {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === pair[0]) depth++;
    else if (text[i] === pair[1] && --depth === 0) return i + 1;
  }
  return -1;
}

const gap = (text, i) => { while (i < text.length && /[ \t\u0001]/.test(text[i])) i++; return i; };

// Skip [optional] arguments, then up to `n` {required} ones. Returns the end.
function skipArgs(text, from, n) {
  let end = from;
  for (let guard = 0; guard < 4; guard++) {
    const i = gap(text, end);
    if (text[i] !== '[') break;
    const close = closing(text, i, '[]');
    if (close < 0 || close - i > 400) break;
    end = close;
  }
  for (let k = 0; k < n; k++) {
    let i = gap(text, end);
    while (text[i] === '[') { const c = closing(text, i, '[]'); if (c < 0) break; i = gap(text, c); }
    if (text[i] !== '{') break;
    const close = closing(text, i);
    if (close < 0) break;
    end = close;
  }
  return end;
}

function cleanTitle(s) {
  return s
    .replace(/(^|[^\\])%[^\n]*\n?/g, '$1')
    .replace(/\\(?:label|footnote|thanks|cite\w*)\s*\{[^{}]*\}/g, '')
    .replace(/\\texorpdfstring\s*\{[^{}]*\}\s*\{([^{}]*)\}/g, '$1')
    .replace(/\\\\(\[[^\]]*\])?/g, ' ')
    .replace(/\\([%&_#$])/g, '$1')
    .replace(/\\[a-zA-Z]+\*?/g, (m) => (GREEK.has(m.slice(1)) ? m.slice(1) : ''))
    .replace(/---/g, '—').replace(/--/g, '–').replace(/``|''/g, '"')
    .replace(/[{}$]/g, '').replace(/~/g, ' ').replace(/\s+/g, ' ').trim();
}
const GREEK = new Set('alpha beta gamma delta epsilon zeta eta theta kappa lambda mu nu xi pi rho sigma tau phi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Phi Psi Omega'.split(' '));

// ---------- Reading the source ----------

const LEVELS = { chapter: 0, section: 1, subsection: 2, subsubsection: 3 };

// Replace LaTeX markup with stand-ins, collecting headings, labels and references on the way.
function clean(source) {
  let t = source;
  const sub = (re, fn) => { t = t.replace(re, fn); };

  sub(/\\verb\*?([^a-zA-Z\s*])[^\n]*?\1/g, (m) => fill(m, TOKEN));
  sub(/\\begin\s*\{(comment|verbatim|lstlisting|minted|filecontents)(\*?)\}[\s\S]*?\\end\s*\{\1\2\}/g, (m) => fill(m));
  // Comments run to the end of their line and take the line break with them.
  sub(/(\\\\|\\%)|%[^\n]*\n?/g, (m, kept) => kept ?? fill(m));
  // Definitions hold code, not prose, even in the middle of the paper.
  sub(/\\iffalse\b[\s\S]*?\\fi\b/g, (m) => fill(m));

  sub(/\\['"`^~=.](\s*\{?)([a-zA-Z])(\}?)/g, (m, open, letter, close) => JOIN.repeat(m.length - 1 - close.length) + letter + JOIN.repeat(close.length));

  const whole = t;
  let from = 0;
  let to = t.length;
  const begin = /\\begin\s*\{document\}/.exec(t);
  if (begin) from = begin.index + begin[0].length;
  const end = t.lastIndexOf('\\end{document}');
  if (end > from) to = end;
  // Everything outside the document body is hidden; positions stay the same.
  t = SKIP.repeat(from) + t.slice(from, to) + SKIP.repeat(t.length - to);

  const labels = []; // { name, pos }
  const refs = []; // { name, pos }
  for (const m of t.matchAll(/\\label\s*(?:\[[^\]]*\])?\{([^}]*)\}/g)) labels.push({ name: m[1].trim(), pos: m.index });

  const env = (names) => new RegExp(`\\\\begin\\s*\\{(${names})(\\*?)\\}[\\s\\S]*?\\\\end\\s*\\{\\1\\2\\}`, 'g');
  sub(env(DROPPED_ENVS), (m) => fill(m));
  // A displayed equation is part of its sentence; keep the full stop it may end with.
  const math = (m, body) => {
    const ends = /[.]\s*(?:\\(?:label|nonumber|notag)\s*(?:\{[^}]*\})?\s*|\\end\s*\{[^}]*\}\s*)*$/.test(body.replace(/\u0001/g, ' '));
    return ends ? `${TOKEN}${SKIP.repeat(m.length - 2)}.` : fill(m, TOKEN);
  };
  sub(env(MATH_ENVS), (m) => math(m, m.slice(0, m.lastIndexOf('\\end'))));
  sub(/\\\[([\s\S]*?)\\\]/g, math);
  sub(/(?<!\\)\$\$([\s\S]*?)(?<!\\)\$\$/g, math);
  sub(/\\\(([\s\S]*?)\\\)/g, (m) => fill(m, TOKEN));
  // A stray $ must not swallow the rest of the paper, so math stops at a blank line.
  sub(/(?<!\\)\$(?:[^$\\\n]|\\[\s\S]|\n(?![ \t]*\n))+?\$/g, (m) => fill(m, TOKEN));

  for (const m of t.matchAll(/\\(?:[a-zA-Z]*ref|autoref|hyperref)\*?\s*(?:\[([^\]]*)\])?\s*(?:\{([^}]*)\})?/g)) {
    const names = m[0].startsWith('\\hyperref') ? m[1] : m[2];
    for (const name of (names || '').split(',')) if (name.trim()) refs.push({ name: name.trim(), pos: m.index });
  }

  // Lists belong to the paragraph that introduces them: blank lines inside don't split it.
  sub(new RegExp(`\\\\begin\\s*\\{(${LIST_ENVS})(\\*?)\\}[\\s\\S]*?\\\\end\\s*\\{\\1\\2\\}`, 'g'), (m) => m
    .replace(/\n(?=\s*\n)/g, SKIP)
    .replace(/\\item\b\s*(?:\[[^\]]*\])?/g, (i) => fill(i, ITEM)));

  // Headings, front matter and the abstract.
  const heads = [];
  let front = -1; // where the front matter ends, if the paper marks it
  let appendix = Infinity;
  const marks = /\\(chapter|section|subsection|subsubsection)(\*?)(?![a-zA-Z])|\\(abstract)\s*(?=\{)|\\(begin|end)\s*\{(abstract|frontmatter)\}|\\(maketitle|appendix)(?![a-zA-Z])/g;
  const hide = [];
  for (const m of t.matchAll(marks)) {
    const [, level, star, absCmd, edge, absEnv, word] = m;
    if (level) {
      let i = gap(t, m.index + m[0].length);
      if (t[i] === '[') { const c = closing(t, i, '[]'); if (c > 0) i = gap(t, c); }
      if (t[i] === '\n') i = gap(t, i + 1);
      if (t[i] !== '{') continue;
      const close = closing(t, i);
      if (close < 0) continue; // still being typed
      heads.push({ level: LEVELS[level], star: !!star, title: cleanTitle(source.slice(i + 1, close - 1)), pos: m.index, end: close });
      hide.push([m.index, close]);
    } else if (absCmd) {
      const i = t.indexOf('{', m.index);
      const close = closing(t, i);
      if (close < 0) continue;
      heads.push({ level: 1, star: true, abstract: true, title: 'Abstract', pos: m.index, end: i + 1 });
      heads.push({ frontMatter: true, pos: close - 1, end: close });
      hide.push([m.index, i + 1], [close - 1, close]);
    } else if (absEnv === 'abstract') {
      const e = m.index + m[0].length;
      if (edge === 'begin') heads.push({ level: 1, star: true, abstract: true, title: 'Abstract', pos: m.index, end: e });
      else heads.push({ frontMatter: true, pos: m.index, end: e });
      hide.push([m.index, e]);
    } else if (absEnv === 'frontmatter') {
      if (edge === 'end') front = m.index + m[0].length;
    } else if (word === 'maketitle') front = Math.max(front, m.index + m[0].length);
    else appendix = Math.min(appendix, m.index);
  }
  heads.sort((a, b) => a.pos - b.pos);
  // A heading ends the paragraph before it, so leave real line breaks in its place.
  const chars = t.split('');
  for (const [a, b] of hide) for (let i = a; i < b; i++) chars[i] = '\n';
  t = chars.join('');

  // What's left: commands, one pass from the left so arguments can nest.
  let out = '';
  let i = 0;
  const command = /\\(?:([a-zA-Z]+)\*?|([\s\S]))/g;
  for (let m; (command.lastIndex = i, m = command.exec(t));) {
    out += t.slice(i, m.index);
    const name = m[1];
    let e = m.index + m[0].length;
    let sign = SKIP;
    if (!name) {
      if (/[%&#_$]/.test(m[2])) { out += SKIP + m[2]; i = e; continue; }
      if (m[2] === '\n') { out += `${SKIP}\n`; i = e; continue; }
      if (m[2] === '\\') e = skipArgs(t, e, 0);
    } else if (name === 'par') {
      out += '\n\n  '; i = e; continue;
    } else if (name === 'paragraph' || name === 'subparagraph') {
      out += `\n\n${SKIP.repeat(e - m.index - 2)}`; i = e; continue; // a run-in heading opens a paragraph
    } else if (name === 'begin' || name === 'end') {
      e = skipArgs(t, e, 1);
      if (name === 'begin') e = skipArgs(t, e, 0);
    } else if (/^(?:[a-zA-Z]*cite[a-zA-Z]*|[a-zA-Z]*ref)$/.test(name)) {
      e = skipArgs(t, e, 1);
      // "\citet{x} showed" starts a sentence; "shown before \cite{x}" doesn't need a word there.
      if (/^(?:[cC]ite(?:t|author)|[tT]extcite|[cCvV]ref|autoref|eqref|ref)$/.test(name)) sign = TOKEN;
    } else if (name in DROP_ARGS) {
      e = skipArgs(t, e, DROP_ARGS[name]);
      if (WORDLIKE.has(name)) sign = TOKEN;
    } else if (!INVISIBLE.has(name) && t[gap(t, e)] !== '{') {
      sign = TOKEN; // one of the author's own macros, most likely a name or symbol
    }
    out += fill(t.slice(m.index, e), sign);
    i = e;
  }
  out += t.slice(i);
  out = out.replace(/[{}]/g, SKIP).replace(/~/g, ' ');

  const title = /\\title\s*(?:\[[^\]]*\])?\s*\{/.exec(whole);
  let paperTitle = '';
  if (title) {
    const open = title.index + title[0].length - 1;
    const close = closing(whole, open);
    if (close > 0) paperTitle = cleanTitle(whole.slice(open + 1, close - 1));
  }
  return { text: out, from, to, heads, labels, refs, front, appendix, title: paperTitle };
}

// ---------- Sentences and words ----------

const ABBREV = /(?:^|[\s(\u0001])(?:e\.g|i\.e|cf|vs|al|ca|approx|resp|viz|figs?|eqs?|eqn|eqns|refs?|secs?|tabs?|chap|no|nos|vol|pp|dr|prof|mr|mrs|ms|st|jr|inc)$/i;

export function splitSentences(text) {
  const out = [];
  let start = 0;
  const push = (end) => {
    const s = text.slice(start, end).replace(/\u0004/g, '').replace(/[\u0001\u0003\s]+/g, ' ').replace(/ (?=[.,;:!?)])/g, '').trim();
    if (/[\p{L}\p{N}]{2}|\u0002/u.test(s) && wordCount(s) > 0) out.push(s);
    start = end;
  };
  const re = /[.!?]+["'”’)\]]*(?=[\s\u0001]+["'“‘(`[]*[\p{Lu}\u0002])|\u0003/gu;
  for (let m; (m = re.exec(text));) {
    if (m[0] === ITEM) { push(m.index); continue; }
    if (m[0][0] === '.' && m[0].length === 1 && ABBREV.test(text.slice(Math.max(start, m.index - 12), m.index))) continue;
    push(m.index + m[0].length);
  }
  push(text.length);
  return out;
}

const wordCount = (s) => (s.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;

const STOP = new Set(('a about above across after again against all almost along already also although always am among an and another any are around as at be because been before being below between both but by '
  + 'can cannot could did do does doing done down due during each either else enough et etc even ever every few first finally for from further furthermore get give given gives had has have having he hence her here his how however '
  + 'i if in indeed instead into is it its itself just last least less let like many may me might more moreover most much must my near need neither next no nor not note now of off often on once one ones only onto or other others otherwise our ours out over own '
  + 'per perhaps quite rather really respectively same second see seen several shall she should show showed shown shows similar similarly since so some still such than that the their them then there thereby therefore these they third this those though three through thus to together too toward towards two '
  + 'under until up upon us use used uses using usually various very via was way we well were what when where whereas whether which while who whom whose why will with within without would yet you your '
  + 'paper section figure table equation appendix work approach propose proposed present presented provide provides consider based new obtain obtained follow following follows allow allows make makes made take takes taken different able including include includes denote denotes denoted define defined respect case cases example set corresponding al').split(/\s+/));

// A light stemmer: enough to match "models" with "modeling", without a dictionary.
export function stem(word) {
  let w = word.toLowerCase().replace(/[’']s?$/, '');
  if (w.length > 4 && /ies$/.test(w)) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(ss|sh|ch|x|z)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && /[^su]s$/.test(w)) w = w.slice(0, -1);
  if (w.length > 6 && /(?:ization|isation)$/.test(w)) w = w.slice(0, -5);
  else if (w.length > 6 && /ation$/.test(w)) w = `${w.slice(0, -3)}`;
  else if (w.length > 5 && /ing$/.test(w) && /[aeiouy]/.test(w.slice(0, -3))) w = w.slice(0, -3);
  else if (w.length > 4 && /ed$/.test(w) && /[aeiouy]/.test(w.slice(0, -2))) w = w.slice(0, -2);
  if (w.length > 4 && /([bdfgmnprt])\1$/.test(w)) w = w.slice(0, -1);
  if (w.length > 4 && /e$/.test(w)) w = w.slice(0, -1);
  if (w.length > 5 && /(?:is|iz)$/.test(w)) w = `${w.slice(0, -1)}z`;
  return w;
}

// The words of a passage, in order, as { stem, word }. Null marks a break in the wording, so a
// phrase never reaches across punctuation or math.
function wordsOf(text) {
  const out = [];
  for (const m of text.matchAll(/(\p{L}[\p{L}\p{N}]*)|([.,;:!?()[\]\u0002])/gu)) {
    out.push(m[1] ? { word: m[1].toLowerCase(), stem: stem(m[1]) } : null);
  }
  return out;
}

// ---------- Topics ----------

export function cleanTopics(topics) {
  const out = [];
  for (const t of Array.isArray(topics) ? topics : []) {
    const name = String(t?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const seen = new Set();
    const keywords = (Array.isArray(t?.keywords) ? t.keywords : [])
      .map((k) => String(k).replace(/\s+/g, ' ').trim().slice(0, 60))
      .filter((k) => k && !seen.has(k.toLowerCase()) && seen.add(k.toLowerCase()))
      .slice(0, 40);
    if (name) out.push({ name, keywords });
    if (out.length === MAX_TOPICS) break;
  }
  return out;
}

// Color sentences and paragraphs by the topic whose keywords they use most. A keyword found
// nearly everywhere says little about any one paragraph, so it counts for less.
function assignTopics(paragraphs, topics) {
  if (!topics.length) return;
  const phrases = topics.flatMap((t, topic) => t.keywords.map((k) => ({ topic, stems: wordsOf(k).filter(Boolean).map((w) => w.stem) })).filter((p) => p.stems.length));
  const uses = (words, stems) => {
    let n = 0;
    for (let i = 0; i + stems.length <= words.length; i++) if (stems.every((s, k) => words[i + k]?.stem === s)) n++;
    return n;
  };
  const words = paragraphs.map((p) => p.sentences.map((s) => wordsOf(s.text)));
  for (const ph of phrases) {
    const df = words.filter((ss) => ss.some((w) => uses(w, ph.stems))).length;
    ph.weight = Math.log(1 + paragraphs.length / Math.max(1, df)) * Math.sqrt(ph.stems.length);
  }
  const best = (scores) => {
    const top = Math.max(...scores);
    return top > 0 ? scores.indexOf(top) : null;
  };
  paragraphs.forEach((p, i) => {
    const total = topics.map(() => 0);
    const on = topics.map(() => 0);
    p.sentences.forEach((s, j) => {
      const scores = topics.map(() => 0);
      for (const ph of phrases) scores[ph.topic] += uses(words[i][j], ph.stems) * ph.weight;
      s.topic = best(scores);
      scores.forEach((v, k) => { total[k] += v; if (v) on[k]++; });
    });
    const t = best(total);
    // One passing mention in a long paragraph doesn't make it the paragraph's topic.
    p.topic = t != null && on[t] >= Math.max(1, p.sentences.length * 0.2) ? t : null;
  });
}

// ---------- Links ----------

const MIN_SIMILARITY = 0.1;
const LINKS_PER_PARAGRAPH = 3;

// Paragraphs in different sections that share distinctive wording (TF-IDF over words and
// two-word phrases), keeping each paragraph's strongest few.
function wordingLinks(paragraphs) {
  const n = paragraphs.length;
  const docs = paragraphs.map((p) => {
    const tf = new Map();
    const add = (key, shown) => { const e = tf.get(key) || { n: 0, shown }; e.n++; tf.set(key, e); };
    const ws = wordsOf(p.sentences.map((s) => s.text).join(' . ')).map((w) => (w && w.word.length > 2 && !STOP.has(w.word) ? w : null));
    ws.forEach((w, i) => {
      if (!w) return;
      add(w.stem, w.word);
      if (ws[i + 1]) add(`${w.stem} ${ws[i + 1].stem}`, `${w.word} ${ws[i + 1].word}`);
    });
    return tf;
  });
  const postings = new Map();
  docs.forEach((tf, i) => { for (const key of tf.keys()) { if (!postings.has(key)) postings.set(key, []); postings.get(key).push(i); } });
  const norms = docs.map(() => 0);
  const weights = docs.map((tf, i) => {
    const w = new Map();
    for (const [key, e] of tf) {
      const v = (1 + Math.log(e.n)) * Math.log(n / postings.get(key).length);
      w.set(key, v);
      norms[i] += v * v;
    }
    return w;
  });
  const pairs = [];
  for (let i = 0; i < n; i++) {
    const score = new Map();
    for (const [key, v] of weights[i]) {
      for (const j of postings.get(key)) if (j > i && paragraphs[j].section !== paragraphs[i].section) score.set(j, (score.get(j) || 0) + v * weights[j].get(key));
    }
    for (const [j, dot] of score) {
      const sim = dot / (Math.sqrt(norms[i] * norms[j]) || 1);
      if (sim >= MIN_SIMILARITY) pairs.push({ from: i, to: j, weight: sim });
    }
  }
  pairs.sort((a, b) => b.weight - a.weight || a.from - b.from || a.to - b.to);
  const count = new Array(n).fill(0);
  const kept = [];
  for (const l of pairs) {
    if (count[l.from] >= LINKS_PER_PARAGRAPH && count[l.to] >= LINKS_PER_PARAGRAPH) continue;
    count[l.from]++; count[l.to]++;
    const shared = [...weights[l.from]].filter(([k]) => weights[l.to].has(k)).map(([k, v]) => ({ k, v: v * weights[l.to].get(k), shown: docs[l.from].get(k).shown }))
      .sort((a, b) => b.v - a.v);
    const words = [];
    for (const s of shared) {
      if (words.some((w) => w.k.split(' ').includes(s.k) || s.k.split(' ').some((x) => w.k.split(' ').includes(x)))) continue;
      words.push(s);
      if (words.length === 4) break;
    }
    kept.push({ type: 'wording', from: l.from, to: l.to, weight: Math.round(l.weight * 1000) / 1000, words: words.map((w) => w.shown) });
  }
  return kept;
}

// \ref and friends: from the paragraph that points to the paragraph or heading pointed at.
function referenceLinks(doc, paragraphs, sections) {
  const place = (pos) => {
    // A label right after a heading names the section; one inside a paragraph, that paragraph.
    const inside = paragraphs.findIndex((p) => pos >= p.pos && pos < p.end);
    const sec = sections.findLast((s) => s.pos <= pos);
    if (sec && pos - sec.end < 300 && !paragraphs.some((p) => p.section === sec.index && p.pos < pos)) return { toSection: sec.index };
    if (inside >= 0) return { to: inside };
    const near = paragraphs.findLast((p) => p.pos <= pos && p.section === sec?.index);
    return near ? { to: near.index } : sec ? { toSection: sec.index } : null;
  };
  const where = new Map(doc.labels.map((l) => [l.name, place(l.pos)]));
  const out = [];
  const seen = new Set();
  for (const r of doc.refs) {
    const from = paragraphs.findIndex((p) => r.pos >= p.pos && r.pos < p.end);
    const target = where.get(r.name);
    if (from < 0 || !target) continue;
    if (target.to === from || (target.to != null && paragraphs[target.to].section === paragraphs[from].section)) continue;
    if (target.toSection === paragraphs[from].section) continue;
    const key = `${from}>${target.to ?? `s${target.toSection}`}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type: 'reference', from, ...target, label: r.name });
  }
  return out;
}

// ---------- Putting it together ----------

// texts: Map of .tex path -> source. Returns plain data, ready to send to the window.
export function buildStructure(texts, { topics = [] } = {}) {
  const order = orderOf(texts);
  const segments = order.segments.filter((s) => !s.unused && s.end > s.start);
  let source = '';
  const map = segments.map((s) => { const at = source.length; source += texts.get(s.file).slice(s.start, s.end); return { ...s, at }; });
  const doc = clean(source);

  const locate = (pos) => {
    const s = map.findLast((x) => x.at <= pos);
    return s && { file: s.file, offset: s.start + pos - s.at, limit: s.at + (s.end - s.start) };
  };
  const lineStarts = new Map();
  const lineAt = (file, offset) => {
    if (!lineStarts.has(file)) {
      const starts = [0];
      const text = texts.get(file);
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
      lineStarts.set(file, starts);
    }
    const starts = lineStarts.get(file);
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };

  // Number the headings as LaTeX would.
  const real = doc.heads.filter((h) => !h.frontMatter);
  const top = Math.min(...real.filter((h) => !h.abstract).map((h) => h.level), 1);
  const counters = [0, 0, 0, 0];
  let lettered = false;
  const sections = [];
  const addSection = (h) => {
    let number = '';
    if (!h.star) {
      if (h.pos > doc.appendix && !lettered) { lettered = true; counters.fill(0); }
      counters[h.level]++;
      counters.fill(0, h.level + 1);
      number = counters.slice(top, h.level + 1).map((c, i) => (i === 0 && lettered ? String.fromCharCode(64 + Math.min(c, 26)) : c)).join('.');
    }
    const at = locate(h.pos);
    const s = { index: sections.length, hasOther: false, number, title: h.title, level: h.abstract ? 0 : h.level - top, pos: h.pos, end: h.end, file: at?.file, line: at ? lineAt(at.file, at.offset) : 1, quote: h.untitled ? '' : source.slice(h.pos, h.abstract ? h.end : Math.min(h.end, at?.limit ?? h.end)) };
    sections.push(s);
    return s;
  };

  // Walk the text between headings, splitting it into paragraphs at blank lines and file breaks.
  const paragraphs = [];
  const cuts = new Set(map.map((s) => s.at));
  const stretch = (from, to, section) => {
    let s = section;
    let start = from;
    const body = doc.text;
    const flush = (end) => {
      const text = body.slice(start, end);
      const lead = text.search(/[^\s\u0001]/);
      if (lead >= 0) {
        const sentences = splitSentences(text);
        const words = sentences.reduce((n, x) => n + wordCount(x), 0);
        if (words >= 3 && !(!section && /^(key ?words|index terms)\b/i.test(sentences[0]))) {
          s = s ?? addSection({ level: top, star: true, untitled: true, title: 'Opening', pos: from, end: from });
          // Start where the source does, so a leading \textbf or \citet is part of the passage.
          let pos = start + lead;
          const soft = start + text.search(/\S/);
          if (!/^%/.test(source.slice(soft)) && soft < pos && !source.slice(soft, pos).includes('\n')) pos = soft;
          let stop = start + text.trimEnd().length;
          const at = locate(pos);
          stop = Math.min(stop, at.limit);
          const quote = source.slice(pos, stop).trimEnd();
          paragraphs.push({
            index: paragraphs.length, section: s.index, pos, end: stop,
            file: at.file, fromLine: lineAt(at.file, at.offset), toLine: lineAt(at.file, at.offset + quote.length),
            quote, words, topic: null,
            sentences: sentences.map((x) => ({ text: x.replace(/\u0002/g, '…'), topic: null })),
          });
        }
      }
      start = end;
    };
    const breaks = [];
    for (const m of body.slice(from, to).matchAll(/\n[ \t\r]*(?=\n)/g)) breaks.push(from + m.index);
    for (const c of cuts) if (c > from && c < to) breaks.push(c);
    for (const b of breaks.sort((x, y) => x - y)) flush(b);
    flush(to);
    // Lets the figure tell "nothing here yet" from "only a figure, table or equation here".
    if (s && /\\begin\s*\{|\\\[|\$\$|\\includegraphics/.test(source.slice(from, to).replace(/(^|[^\\])%.*/g, '$1'))) s.hasOther = true;
  };

  const heads = doc.heads;
  const firstReal = heads.find((h) => !h.frontMatter && !h.abstract);
  const lead = heads.length ? heads[0].pos : doc.to;
  // Text before the first heading counts only once the title block is over.
  if (doc.front >= 0 ? doc.front < lead : !heads.length) stretch(Math.max(doc.from, doc.front), lead, null);
  heads.forEach((h, i) => {
    const to = heads[i + 1]?.pos ?? doc.to;
    if (!h.frontMatter) stretch(h.end, to, addSection(h));
    else {
      const from = Math.max(h.end, doc.front);
      // After the abstract: a letter-style paper may open without a heading.
      if (from < to && (doc.front >= 0 || !firstReal)) stretch(from, to, null);
    }
  });

  assignTopics(paragraphs, topics);
  const links = [...wordingLinks(paragraphs), ...referenceLinks(doc, paragraphs, sections)];
  return {
    title: doc.title,
    mainFile: order.main,
    topics,
    sections: sections.map(({ pos, end, ...s }) => s),
    paragraphs: paragraphs.map(({ pos, end, ...p }) => p),
    links,
    stats: {
      paragraphs: paragraphs.length,
      sentences: paragraphs.reduce((n, p) => n + p.sentences.length, 0),
      words: paragraphs.reduce((n, p) => n + p.words, 0),
      wording: links.filter((l) => l.type === 'wording').length,
      references: links.filter((l) => l.type === 'reference').length,
    },
  };
}
