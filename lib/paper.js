// The local snapshot of an Overleaf project: unzips Overleaf's project download into a folder
// Claude can read, and works out reading order across \input/\include'd files so reviewer
// comments can be sorted the way they appear in the paper.
import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { findMatches } from './edits.js';

const TEXT_EXT = /\.(tex|bib|sty|cls|bst|bbl|txt|md|csv|dat|tikz|pgf|ltx|cfg|def)$/i;
const MAX_TOTAL_BYTES = 500 * 1024 * 1024;

export async function extractSnapshot(zipBuffer, dir) {
  const entries = unzipSync(new Uint8Array(zipBuffer));
  const root = path.resolve(dir);
  const files = [];
  let total = 0;
  await fs.mkdir(root, { recursive: true });
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith('/')) continue;
    const target = path.resolve(root, name);
    if (!target.startsWith(root + path.sep)) continue; // ignore paths that escape the folder
    total += data.length;
    if (total > MAX_TOTAL_BYTES) throw new Error('The project is too large to copy (over 500 MB).');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
    files.push(path.relative(root, target).split(path.sep).join('/'));
  }
  // Remove files that were deleted in Overleaf since the last copy.
  const keep = new Set(files);
  for (const existing of await walk(root)) {
    if (!keep.has(existing)) await fs.rm(path.join(root, existing), { force: true });
  }
  return files.sort();
}

async function walk(root, rel = '') {
  const out = [];
  let entries;
  try { entries = await fs.readdir(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...await walk(root, r));
    else out.push(r);
  }
  return out;
}

export async function listFiles(dir) {
  return (await walk(path.resolve(dir))).sort();
}

export const isTextFile = (f) => TEXT_EXT.test(f);

export async function readText(dir, rel) {
  const target = safePath(dir, rel);
  return fs.readFile(target, 'utf8');
}

export async function writeText(dir, rel, text) {
  const target = safePath(dir, rel);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text);
}

function safePath(dir, rel) {
  const root = path.resolve(dir);
  const target = path.resolve(root, String(rel));
  if (!target.startsWith(root + path.sep)) throw new Error(`Not a file in the project: ${rel}`);
  return target;
}

// ---------- Reading order ----------

// The paper's reading order as a list of { file, start, end } stretches of source text:
// the main file, with each \input'd file spliced in where it is included.
export async function readingOrder(dir, files) {
  return orderOf(await readTexFiles(dir, files));
}

// Every .tex file's text, by path.
export async function readTexFiles(dir, files) {
  const tex = files.filter((f) => /\.tex$/i.test(f));
  const texts = new Map();
  await Promise.all(tex.map(async (f) => texts.set(f, await readText(dir, f).catch(() => ''))));
  return texts;
}

// The same, from texts already in memory. Files the main file never includes come last and
// are marked `unused`.
export function orderOf(texts) {
  const tex = [...texts.keys()];
  const main = pickMain(tex, texts);
  const segments = [];
  const visiting = new Set();

  function visit(file) {
    if (visiting.has(file) || segments.length > 5000) return;
    visiting.add(file);
    const text = texts.get(file) ?? '';
    const base = path.posix.dirname(file);
    let pos = 0;
    for (const inc of includes(text)) {
      const target = resolveInclude(inc.name, base, texts);
      if (!target) continue;
      segments.push({ file, start: pos, end: inc.index });
      visit(target);
      pos = inc.index;
    }
    segments.push({ file, start: pos, end: text.length });
    visiting.delete(file);
  }
  if (main) visit(main);
  const reached = new Set(segments.map((s) => s.file));
  for (const f of tex.sort()) if (!reached.has(f)) segments.push({ file: f, start: 0, end: (texts.get(f) ?? '').length, unused: true });
  return { main, segments };
}

function pickMain(tex, texts) {
  const candidates = tex.filter((f) => /\\documentclass/.test(texts.get(f) ?? ''));
  if (!candidates.length) return tex.find((f) => /(^|\/)main\.tex$/i.test(f)) ?? tex[0] ?? null;
  return candidates.find((f) => /(^|\/)main\.tex$/i.test(f))
    ?? candidates.find((f) => /\\begin\{document\}/.test(texts.get(f)))
    ?? candidates[0];
}

function* includes(text) {
  const re = /\\(?:input|include|subfile)\s*\{([^}]+)\}/g;
  let m;
  while ((m = re.exec(text))) {
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    if (/(^|[^\\])%/.test(text.slice(lineStart, m.index))) continue; // commented out
    yield { name: m[1].trim(), index: m.index };
  }
}

function resolveInclude(name, base, texts) {
  const tries = [name, `${name}.tex`];
  for (const t of tries) {
    for (const candidate of [t, path.posix.join(base, t)]) {
      const norm = path.posix.normalize(candidate).replace(/^\.\//, '');
      if (texts.has(norm)) return norm;
    }
  }
  return null;
}

// A single number giving where (file, offset) falls in the paper's reading order.
export function paperPosition(order, file, offset) {
  let before = 0;
  for (const s of order.segments) {
    if (s.file === file && offset >= s.start && offset <= s.end) return before + (offset - s.start);
    before += s.end - s.start;
  }
  return Number.MAX_SAFE_INTEGER;
}

// Find a quoted passage in a file and return its offset, or -1.
export function locate(text, quote) {
  if (!quote) return -1;
  const hits = findMatches(text, quote);
  return hits.length ? hits[0].from : -1;
}
