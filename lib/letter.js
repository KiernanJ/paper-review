// The response-to-reviewers letter, built from each comment and the reply written for it.

const groupByReviewer = (comments) => {
  const groups = new Map();
  for (const c of comments) {
    const key = c.reviewer || 'Reviewer';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  return groups;
};

const statusNote = (c) => (c.status === 'wontfix' && !c.response?.trim() ? '_No change made._' : '');

export function letterMarkdown(title, comments) {
  const lines = [`# Response to reviewers${title ? `: ${title}` : ''}`, ''];
  for (const [reviewer, items] of groupByReviewer(comments)) {
    lines.push(`## ${reviewer}`, '');
    for (const c of items) {
      lines.push(`**Comment ${c.id}.**`, '', ...c.text.trim().split('\n').map((l) => `> ${l}`), '');
      const reply = c.response?.trim() || statusNote(c) || '_[Reply to be written]_';
      lines.push(`**Response.** ${reply}`, '');
    }
  }
  return lines.join('\n');
}

const TEX_SPECIAL = { '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', $: '\\$', '&': '\\&', '#': '\\#', _: '\\_', '%': '\\%', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
const texEscape = (s) => s.replace(/[\\{}$&#_%~^]/g, (ch) => TEX_SPECIAL[ch]);

// Reviewer comments are plain text, so they are escaped. Replies are written by the author
// for a LaTeX letter and may contain LaTeX, so they are kept as they are.
export function letterLatex(title, comments) {
  const lines = [
    '\\documentclass[11pt]{article}',
    '\\usepackage[margin=1in]{geometry}',
    '\\usepackage{xcolor}',
    '\\newenvironment{reviewercomment}{\\begin{quote}\\itshape\\color{black!70}}{\\end{quote}}',
    '\\begin{document}',
    `\\section*{Response to reviewers${title ? `: ${texEscape(title)}` : ''}}`,
    '',
  ];
  for (const [reviewer, items] of groupByReviewer(comments)) {
    lines.push(`\\subsection*{${texEscape(reviewer)}}`, '');
    for (const c of items) {
      lines.push(`\\paragraph{Comment ${texEscape(c.id)}.}`);
      lines.push('\\begin{reviewercomment}', texEscape(c.text.trim()), '\\end{reviewercomment}');
      const reply = c.response?.trim() || (c.status === 'wontfix' ? 'No change made.' : '[Reply to be written]');
      lines.push(`\\noindent\\textbf{Response.} ${reply}`, '');
    }
  }
  lines.push('\\end{document}', '');
  return lines.join('\n');
}
