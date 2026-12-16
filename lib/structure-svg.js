// Draws a paper's structure (from lib/structure.js) as a skeleton: the spine is the paper,
// each rib a section, each circle a paragraph, each dot under it a sentence, and the curves
// join paragraphs that share ideas. Returns SVG text, so the same code draws the live view
// and the exported image. Pure functions with no Node imports: the app window uses them too.

// Topic colors, in a fixed order. Checked for color-blind readers on each background, every
// pair against every other.
export const THEMES = {
  light: { bg: '#fcfbf8', ink: '#1f1f1d', soft: '#5d5c58', bone: '#3a3a3c', link: '#8d8b85', other: '#c9c6be', topics: ['#257de0', '#f47230', '#00b894', '#9c2f86'] },
  dark: { bg: '#1f1f22', ink: '#e6e4df', soft: '#a3a19a', bone: '#b9b7b0', link: '#85837d', other: '#5e5d60', topics: ['#338ced', '#e76624', '#00a888', '#9c2f86'] },
};

export const MAX_TOPICS = THEMES.light.topics.length;

const SLOPE = 0.045; // how far ribs drop on the way out
const DOT = 4.4; // distance between sentence dots
const DOTS_DOWN = 12; // then start another column
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Helvetica, Arial, sans-serif";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const n = (v) => Math.round(v * 10) / 10;
const estimate = (text, size, weight = 400) => text.length * size * (weight >= 600 ? 0.58 : 0.53);
const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
export const radius = (sentences) => Math.min(11, 4.6 + 1.7 * Math.sqrt(sentences));

function wrap(text, width, size, weight, measure) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (line && measure(next, size, weight) > width) { lines.push(line); line = word; } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

// options:
//   theme        'light' or 'dark'
//   targetWidth  width to aim for; paragraphs sit closer together in a narrow pane
//   frame        add the title, central message, legend and counts (for the exported image)
//   measure      (text, size, weight) -> width, if the caller can measure text
export function renderStructure(data, { theme = 'light', targetWidth = 1280, frame = null, measure = estimate } = {}) {
  const c = THEMES[theme] || THEMES.light;
  const compact = !frame && targetWidth < 1000;
  const big = compact ? 17 : 23;
  const small = compact ? 11.5 : 12.5;
  const { sections, paragraphs, links } = data;
  const color = (topic) => (topic == null ? c.other : c.topics[topic] ?? c.other);

  // ---------- Rows: one rib each ----------
  // A heading followed straight away by a subheading has no rib of its own; it sits on top of
  // the subheading's, as "2" does above "2.1". An empty section keeps a bare stub.
  const bySection = sections.map(() => []);
  for (const p of paragraphs) bySection[p.section].push(p);
  const rows = [];
  let waiting = [];
  sections.forEach((s, i) => {
    waiting.push(s);
    const next = sections[i + 1];
    if (!bySection[i].length && next && next.level > s.level) return;
    rows.push({ heads: waiting, section: s, paragraphs: bySection[i], side: rows.length % 2 ? 1 : -1 });
    waiting = [];
  });
  const rowOf = new Map();
  for (const r of rows) for (const h of r.heads) rowOf.set(h.index, r);

  const longest = (side) => Math.max(1, ...rows.filter((r) => r.side === side).map((r) => r.paragraphs.length));
  const margin = compact ? 20 : 42;
  const step = Math.max(25, Math.min(64, (targetWidth - margin * 2 - 60) / (longest(-1) + longest(1))));
  const first = Math.min(43, step + 6);

  // ---------- Positions (the spine is x = 0) ----------
  const at = []; // paragraph index -> { x, y, r }
  const bottom = { '-1': -Infinity, 1: -Infinity };
  let left = 60;
  let right = 60;
  let y = 30;
  for (const r of rows) {
    r.titles = r.heads.map((h) => {
      const size = h.level === 0 ? big : small;
      const weight = h.level === 0 ? 700 : 400;
      const text = clip([h.number, h.title || 'Untitled'].filter(Boolean).join(' '), h.level === 0 ? 56 : 72);
      return { section: h, size, weight, text, width: measure(text, size, weight) };
    });
    const above = r.titles.reduce((sum, t) => sum + t.size + 5, 8);
    y = Math.max(y + (compact ? 42 : 46), bottom[r.side] + above + 6);
    r.y = y;
    let low = y;
    r.paragraphs.forEach((p, i) => {
      const x = r.side * (first + i * step);
      const rad = radius(p.sentences.length);
      const py = y + Math.abs(x) * SLOPE + 2;
      at[p.index] = { x, y: py, r: rad, side: r.side };
      low = Math.max(low, py + rad + 4 + Math.min(p.sentences.length, DOTS_DOWN) * DOT);
    });
    r.end = r.paragraphs.length ? first + (r.paragraphs.length - 1) * step : 26;
    bottom[r.side] = low;
    const reach = Math.max(r.end + 16, ...r.titles.map((t) => t.width + 12));
    if (r.side < 0) left = Math.max(left, reach); else right = Math.max(right, reach);
  }
  const tail = Math.max(y + 42, bottom[-1] + 8, bottom[1] + 8);

  // ---------- Links ----------
  const curves = links.map((l) => {
    const a = at[l.from];
    const target = l.to != null ? at[l.to] : rowOf.has(l.toSection) ? { x: 0, y: rowOf.get(l.toSection).y, side: 0 } : null;
    if (!a || !target) return '';
    const dy = target.y - a.y;
    const bulge = a.side === target.side ? a.side * Math.min(70, 14 + Math.abs(dy) * 0.12) : 0;
    const d = `M${n(a.x)} ${n(a.y)}C${n(a.x + bulge)} ${n(a.y + dy * 0.38)} ${n(target.x + bulge)} ${n(target.y - dy * 0.38)} ${n(target.x)} ${n(target.y)}`;
    const ref = l.type === 'reference';
    return `<path class="link ${l.type}" data-from="${l.from}"${l.to != null ? ` data-to="${l.to}"` : ` data-to-section="${l.toSection}"`} d="${d}" stroke-width="${ref ? 0.8 : n(0.6 + Math.min(0.9, l.weight * 1.8))}"${ref ? ' stroke-dasharray="3 2.5"' : ''}/>`;
  });

  // ---------- Bones, paragraphs, sentences ----------
  const ribs = rows.map((r) => `<line x1="0" y1="${n(r.y)}" x2="${n(r.side * r.end)}" y2="${n(r.y + r.end * SLOPE + 2)}"/>`);
  const nodes = rows.filter((r) => r.heads.some((h) => h.level === 0)).map((r) => `<circle cx="0" cy="${n(r.y)}" r="4"/>`);
  const stubs = rows.filter((r) => !r.paragraphs.length).map((r) => `<circle class="empty" data-empty="${r.section.index}" cx="${r.side * 32}" cy="${n(r.y + 32 * SLOPE + 2)}" r="5.5" fill="${c.bg}" stroke="${c.soft}"${r.section.hasOther ? '' : ' stroke-dasharray="2 2"'}/>`);
  const marks = paragraphs.map((p) => {
    const m = at[p.index];
    const cols = Math.ceil(p.sentences.length / DOTS_DOWN);
    const dots = p.sentences.map((s, i) => {
      const cx = m.x + (Math.floor(i / DOTS_DOWN) - (cols - 1) / 2) * 5;
      return `<circle cx="${n(cx)}" cy="${n(m.y + m.r + 5 + (i % DOTS_DOWN) * DOT)}" r="1.5" fill="${color(s.topic)}"/>`;
    }).join('');
    const depth = m.r + 5 + Math.min(p.sentences.length, DOTS_DOWN) * DOT;
    return `<g class="para" data-p="${p.index}" data-topic="${p.topic ?? 'other'}" tabindex="0" role="button" aria-label="${esc(`Paragraph ${p.index + 1}: ${clip(p.sentences[0]?.text ?? '', 80)}`)}">`
      + `<rect x="${n(m.x - Math.min(16, step / 2))}" y="${n(m.y - m.r - 2)}" width="${n(Math.min(32, step))}" height="${n(m.r + depth + 2)}" fill="transparent"/>`
      + `<circle class="dot" cx="${n(m.x)}" cy="${n(m.y)}" r="${n(m.r)}" fill="${color(p.topic)}" stroke="${c.bg}" stroke-width="1.5"/>${dots}</g>`;
  });
  const titles = rows.flatMap((r) => {
    let ty = r.y - 9;
    return [...r.titles].reverse().map((t) => {
      const out = `<text class="head" data-s="${t.section.index}" x="${r.side * 9}" y="${n(ty)}" text-anchor="${r.side < 0 ? 'end' : 'start'}" font-size="${t.size}" font-weight="${t.weight}" fill="${t.weight > 400 ? c.ink : c.soft}">${esc(t.text)}</text>`;
      ty -= t.size + 5;
      return out;
    });
  });

  // ---------- Page ----------
  let width = left + right + margin * 2;
  let originX = margin + left;
  if (width < targetWidth) { originX += (targetWidth - width) / 2; width = targetWidth; }
  let originY = compact ? 26 : 34;
  const header = [];
  const footer = [];
  let height = originY + tail + 16;
  if (frame) {
    let ty = 62;
    const inner = width - margin * 2;
    for (const line of wrap(frame.title || 'The skeleton of a paper', inner, 36, 700, measure).slice(0, 3)) {
      header.push(`<text x="${margin}" y="${ty}" font-size="36" font-weight="700" fill="${c.ink}">${esc(line)}</text>`);
      ty += 42;
    }
    ty -= 8;
    for (const line of wrap(frame.message || '', inner, 18, 400, measure).slice(0, 4)) {
      header.push(`<text x="${margin}" y="${ty}" font-size="18" fill="${c.soft}">${esc(line)}</text>`);
      ty += 25;
    }
    originY = ty + 22;
    let fy = originY + tail + 42;
    if (data.topics.length) {
      let x = margin;
      for (const [i, name] of [...data.topics.map((t) => t.name), 'other'].entries()) {
        const w = 22 + measure(name, 18) + 28;
        if (x > margin && x + w > width - margin) { x = margin; fy += 28; }
        footer.push(`<circle cx="${n(x + 7)}" cy="${fy - 6}" r="7" fill="${color(i < data.topics.length ? i : null)}"/><text x="${n(x + 22)}" y="${fy}" font-size="18" fill="${c.ink}">${esc(name)}</text>`);
        x += w;
      }
      fy += 30;
    }
    const s = data.stats;
    const count = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
    footer.push(`<text x="${margin}" y="${fy}" font-size="14" fill="${c.soft}">${esc(`${count(s.paragraphs, 'paragraph')}, ${count(s.sentences, 'sentence')}. Solid curves: ${count(s.wording, 'link')} from shared wording. Dashed: ${count(s.references, 'cross-reference')}.`)}</text>`);
    height = fy + 28;
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(width)} ${n(height)}" width="${n(width)}" height="${n(height)}" font-family="${FONT}" role="group" aria-label="Structure of the paper">`
    + `<rect width="100%" height="100%" fill="${c.bg}"/>${header.join('')}`
    + `<g transform="translate(${n(originX)} ${n(originY)})">`
    + `<g class="links" fill="none" stroke="${c.link}" stroke-opacity="0.5">${curves.join('')}</g>`
    + `<g stroke="${c.bone}" stroke-linecap="round"><line x1="0" y1="0" x2="0" y2="${n(tail)}" stroke-width="5"/><g stroke-width="1.6">${ribs.join('')}</g></g>`
    + `<g fill="${c.bone}"><circle cx="0" cy="0" r="${compact ? 13 : 17}" class="skull"/>${nodes.join('')}</g>`
    + `${stubs.join('')}<g class="paras">${marks.join('')}</g>`
    + `<g class="heads" stroke="${c.bg}" stroke-width="3.5" stroke-linejoin="round" paint-order="stroke">${titles.join('')}</g>`
    + `</g>${footer.join('')}</svg>`;
  // `spine` is its x; `bones` is the part of the page the skeleton covers, without the blank margins.
  const bones = { left: originX - left, right: originX + right, top: originY, bottom: originY + tail };
  return { svg, width, height, spine: originX, bones };
}
