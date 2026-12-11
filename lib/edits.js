// Edit blocks: the only way Claude can propose a change to the paper, plus the checks that
// keep Polish mode to small fixes and a word-level diff for showing changes. Also task blocks,
// in which Claude proposes revision tasks for the Draft plan.
// Pure functions with no Node imports: used by both the main process and the app window.

// Claude writes each proposed change as a fenced block:
//
// ```edit
// file: sections/intro.tex
// comment: R1.3
// why: Subject-verb agreement
// --- find
// The results shows that
// --- replace
// The results show that
// ```
//
// In Draft mode Claude can also propose revision tasks for the plan, one per fenced block:
//
// ```task
// kind: clarity
// summary: Define the noise model before using it
// file: sections/method.tex
// section: Method
// quote: We assume the noise is bounded
// ---
// What to do and why, as an instruction to the author.
// ```
const OPEN = /^```(edit|task)[^\n]*\n/gm;
const CLOSE = /^```[ \t]*$/m;

// Split an assistant message into markdown, edit-block and task-block segments. A block that
// is still being streamed (no closing fence yet) comes back with complete: false. Edit and
// task blocks are numbered separately, so adding task blocks never shifts an edit's index.
export function splitMessage(text) {
  const segments = [];
  let pos = 0;
  const counts = { edit: 0, task: 0 };
  OPEN.lastIndex = 0;
  let m;
  const seg = (type, complete, body) => (type === 'task'
    ? { type, index: counts.task++, complete, task: parseTask(body) }
    : { type, index: counts.edit++, complete, edit: parseEdit(body) });
  while ((m = OPEN.exec(text))) {
    if (m.index > pos) segments.push({ type: 'md', text: text.slice(pos, m.index) });
    const type = m[1];
    const bodyStart = m.index + m[0].length;
    const rest = text.slice(bodyStart);
    const close = CLOSE.exec(rest);
    if (!close) {
      segments.push(seg(type, false, rest));
      pos = text.length;
      break;
    }
    segments.push(seg(type, true, rest.slice(0, close.index)));
    pos = bodyStart + close.index + close[0].length;
    OPEN.lastIndex = pos;
  }
  if (pos < text.length) segments.push({ type: 'md', text: text.slice(pos) });
  return segments;
}

export const TASK_KINDS = ['structure', 'content', 'clarity', 'style', 'figure', 'other'];

export function parseTask(body) {
  const task = { kind: 'other', summary: '', file: '', section: '', quote: '', text: '', error: null };
  const lines = body.split('\n');
  const text = [];
  let inText = false;
  for (const line of lines) {
    if (!inText && /^---\s*$/.test(line)) { inText = true; continue; }
    if (inText) { text.push(line); continue; }
    const h = line.match(/^\s*(kind|summary|file|section|quote)\s*:\s*(.*)$/i);
    if (h) task[h[1].toLowerCase()] = h[2].trim();
    else if (line.trim()) text.push(line); // no "---": treat the rest as the task text
  }
  task.text = text.join('\n').trim();
  task.kind = task.kind.toLowerCase();
  if (!TASK_KINDS.includes(task.kind)) task.kind = 'other';
  task.file = task.file.replace(/^\.?\//, '');
  task.quote = task.quote.replace(/^["“]|["”]$/g, '');
  if (!task.text && !task.summary) task.error = 'The task is empty.';
  if (!task.text) task.text = task.summary;
  return task;
}

export function parseTasks(text) {
  return splitMessage(text).filter((s) => s.type === 'task' && s.complete).map((s) => s.task);
}

export function parseEdits(text) {
  return splitMessage(text).filter((s) => s.type === 'edit' && s.complete).map((s) => s.edit);
}

export function parseEdit(body) {
  const edit = { file: '', comment: '', why: '', find: '', replace: '', error: null };
  const lines = body.split('\n');
  let section = 'head';
  const find = [];
  const replace = [];
  for (const line of lines) {
    if (/^---\s*find\s*$/i.test(line)) { section = 'find'; continue; }
    if (/^---\s*replace\s*$/i.test(line)) { section = 'replace'; continue; }
    if (section === 'head') {
      // "task:" (Draft mode) and "comment:" (Review mode) both name the item the edit is for.
      const h = line.match(/^\s*(file|comment|task|why)\s*:\s*(.*)$/i);
      if (h) edit[h[1].toLowerCase() === 'task' ? 'comment' : h[1].toLowerCase()] = h[2].trim();
    } else if (section === 'find') find.push(line);
    else replace.push(line);
  }
  // Drop the trailing empty line left by the newline before the next marker or fence.
  const join = (arr) => {
    if (arr.length && arr[arr.length - 1] === '') arr = arr.slice(0, -1);
    return arr.join('\n');
  };
  edit.find = join(find);
  edit.replace = join(replace);
  edit.file = edit.file.replace(/^\.?\//, '');
  if (!edit.file) edit.error = 'The edit does not say which file it is in.';
  else if (!edit.find.trim()) edit.error = 'The edit has no text to find.';
  else if (edit.find === edit.replace) edit.error = 'The edit does not change anything.';
  return edit;
}

// ---------- Polish mode limits ----------

// LaTeX that Polish mode must never alter: citations, cross-references, labels, file
// inclusions, environment names, math, and numbers.
const PROTECTED = new RegExp([
  String.raw`\\(?:[a-zA-Z]*cite[a-zA-Z]*|[cC]?ref|eqref|autoref|pageref|nameref|label|input|include|subfile|includegraphics|begin|end|url|href|footnote)\*?(?:\[[^\]]*\])*\{[^}]*\}`,
  String.raw`\$\$[\s\S]*?\$\$`,
  String.raw`\$[^$]*\$`,
  String.raw`\\\([\s\S]*?\\\)`,
  String.raw`\\\[[\s\S]*?\\\]`,
  String.raw`\d+(?:[.,]\d+)*`,
].join('|'), 'g');

export const POLISH_LIMITS = { maxFindChars: 1500, minChangedTokens: 8, maxChangedShare: 0.35 };

function protectedTokens(s) {
  return (s.match(PROTECTED) || []).map((t) => t.replace(/\s+/g, '')).sort();
}

// Is this edit small enough, and safe enough, for Polish mode to apply without asking?
export function checkPolish(edit) {
  if (edit.error) return { ok: false, reason: edit.error };
  if (edit.find.length > POLISH_LIMITS.maxFindChars) {
    return { ok: false, reason: 'Covers too much text for a polish edit.' };
  }
  const before = protectedTokens(edit.find);
  const after = protectedTokens(edit.replace);
  if (before.length !== after.length || before.some((t, i) => t !== after[i])) {
    return { ok: false, reason: 'Changes math, a citation, a reference, a label or a number.' };
  }
  const words = wordTokens(edit.find).length;
  const changed = countChanged(edit.find, edit.replace);
  const limit = Math.max(POLISH_LIMITS.minChangedTokens, Math.ceil(words * POLISH_LIMITS.maxChangedShare));
  if (changed > limit) {
    return { ok: false, reason: `Rewrites too much for a polish edit (${changed} words changed).` };
  }
  return { ok: true };
}

const wordTokens = (s) => s.match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) || [];

function countChanged(a, b) {
  return diffTokens(wordTokens(a), wordTokens(b)).reduce((n, op) => n + (op.op === '=' ? 0 : op.count), 0);
}

// ---------- Word diff ----------

const displayTokens = (s) => s.match(/\s+|[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) || [];

// Longest-common-subsequence diff over token arrays. Returns runs of
// { op: '=' | '-' | '+', tokens, count }.
function diffTokens(a, b) {
  // Trim the common prefix and suffix first: most edits touch a few words in a long sentence.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops = [];
  const push = (op, tokens) => {
    if (!tokens.length) return;
    const last = ops[ops.length - 1];
    if (last && last.op === op) { last.tokens.push(...tokens); last.count += tokens.length; } else ops.push({ op, tokens: [...tokens], count: tokens.length });
  };
  push('=', a.slice(0, start));
  const n = midA.length;
  const m = midB.length;
  if (n * m > 4_000_000) {
    push('-', midA);
    push('+', midB);
  } else {
    const w = m + 1;
    const table = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * w + j] = midA[i] === midB[j] ? table[(i + 1) * w + j + 1] + 1 : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { push('=', [midA[i]]); i++; j++; } else if (table[(i + 1) * w + j] >= table[i * w + j + 1]) { push('-', [midA[i]]); i++; } else { push('+', [midB[j]]); j++; }
    }
    push('-', midA.slice(i));
    push('+', midB.slice(j));
  }
  push('=', a.slice(endA));
  return ops;
}

// Word-level diff for display: [{ op, text }].
export function wordDiff(before, after) {
  return diffTokens(displayTokens(before), displayTokens(after)).map((op) => ({ op: op.op, text: op.tokens.join('') }));
}

// ---------- Finding text ----------

// Where does `needle` occur in `text`? Exact matches first; failing that, matches that
// differ only in whitespace (line breaks in the .tex often differ from Claude's copy).
export function findMatches(text, needle) {
  const out = [];
  if (!needle) return out;
  let i = text.indexOf(needle);
  while (i >= 0) {
    out.push({ from: i, to: i + needle.length });
    i = text.indexOf(needle, i + 1);
  }
  if (out.length) return out;
  const trimmed = needle.trim();
  if (!trimmed) return out;
  const pattern = trimmed.split(/\s+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  const re = new RegExp(pattern, 'g');
  let m;
  while ((m = re.exec(text))) {
    out.push({ from: m.index, to: m.index + m[0].length });
    if (m[0].length === 0) re.lastIndex++;
  }
  return out;
}
