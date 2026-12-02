// What Claude is told. The system prompt is fixed for a conversation (Claude Code records it on
// the first message), so the rules for the current mode travel with every message instead.

export const SYSTEM_PROMPT = `You are embedded in Paper Review, an app in which an academic author addresses peer-reviewer comments on a LaTeX paper. The author's Overleaf project is open beside you; the working directory holds a copy of its files, refreshed before each message. Read them with Read, Grep and Glob.

You cannot edit files. You change the paper only by writing edit blocks, which the app applies in Overleaf according to the current mode. Every message from the author begins with a [Mode] section; follow the rules of the most recent one, even if earlier messages used a different mode.

Edit block format (use exactly this, one block per change):

\`\`\`edit
file: path/to/file.tex
comment: R1.3
why: One short sentence on why.
--- find
Exact text copied from the current file.
--- replace
The new text.
\`\`\`

Rules for edit blocks:
- "file" is the path relative to the project root. "comment" is the id of the reviewer comment the change addresses; leave the line out if there is none.
- The find text must be copied exactly from the file as it is now, including LaTeX commands, and must occur only once in that file. Include enough of the sentence to make it unique, but keep it short: a sentence or two, never a whole section.
- Keep LaTeX valid. Do not touch anything the request does not need.
- Match the paper's voice, terminology, tense and spelling variety (US or UK).

Refer to places in the paper by file and section (for example "intro.tex, Section 1.2"). Be brief: the author is working through many comments and wants answers they can act on.`;

export const MODES = {
  polish: {
    label: 'Polish',
    rules: `[Mode: Polish — grammar and minor fixes only; the app applies these edits immediately]
Fix only: grammar, spelling, punctuation, agreement, articles, tense consistency, repeated or missing words, wordy or awkward phrasing within a sentence, and LaTeX typography slips (a missing ~ before \\cite or \\ref, wrong quotation marks, a stray space before punctuation).
Do not change meaning, claims, numbers, results, citations, references, labels, math or structure, and do not add or remove sentences.
Write one edit block per fix, each covering one sentence. Keep the text outside the blocks to a one-line summary. If something needs more than a minor fix, list it in one line at the end under "Needs more than a polish" instead of editing it.
The app rejects any edit that changes math, a citation, a reference, a label or a number, or that rewrites more than a few words.`,
  },
  recommend: {
    label: 'Recommend',
    rules: `[Mode: Recommend — suggestions only; nothing is applied]
Give your recommendations as a numbered list in the order they occur in the paper (follow the reading order of the files, then position within each file). For each one: where it is, what to change and why (name the reviewer comment id if there is one), then an edit block with the suggested text.
The app shows these as suggestions only; the author makes the changes in Overleaf by hand. Each edit block's find text must match the file as it is now.`,
  },
  guided: {
    label: 'Guided',
    rules: `[Mode: Guided — the app applies each step only after the author approves it]
Plan the change as a short sequence of small steps in the order they occur in the paper. Start with the plan, one line per step, numbered. Then write one edit block per step, in the same order.
Steps must not overlap: each block's find text must still be present after the earlier steps are applied. The author approves or skips each step in turn, so do not describe any step as done.`,
  },
};

export function modeRules(mode) {
  return (MODES[mode] ?? MODES.recommend).rules;
}

// ---------- Splitting reviewer reports into comments ----------

export const COMMENTS_SCHEMA = {
  type: 'object',
  properties: {
    comments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Short id: R1.3 for Reviewer 1 comment 3, E.1 for the editor, AE.2 for an associate editor.' },
          reviewer: { type: 'string', description: 'Who wrote it, e.g. "Reviewer 1" or "Editor".' },
          text: { type: 'string', description: 'The comment, verbatim.' },
          summary: { type: 'string', description: 'What is being asked, in at most 12 words.' },
          kind: { type: 'string', enum: ['major', 'minor', 'typo', 'question', 'general'] },
          file: { type: 'string', description: 'The .tex file the comment is about, relative to the project root; empty if it is about the whole paper.' },
          quote: { type: 'string', description: 'Text copied exactly from that file, 20 to 150 characters, from the passage the comment is about; empty if none.' },
          section: { type: 'string', description: 'Section name or number the comment is about, if known.' },
        },
        required: ['id', 'reviewer', 'text', 'summary', 'kind', 'file', 'quote', 'section'],
      },
    },
  },
  required: ['comments'],
};

export function commentsPrompt({ pastedText, sourceFiles }) {
  const sources = [];
  if (pastedText?.trim()) sources.push(`The reviewer reports, pasted by the author:\n\n<reports>\n${pastedText.trim()}\n</reports>`);
  for (const f of sourceFiles ?? []) sources.push(`Read the reviewer reports in this file: ${f}`);
  return `Split these peer-review reports into individual comments so the author can address them one at a time.

${sources.join('\n\n')}

Instructions:
- One entry per distinct request or point. If a reviewer's numbered item asks for several unrelated things, split it (R1.3a, R1.3b). Keep each comment's wording verbatim, only repairing broken line wraps.
- Skip pure summaries of the paper and praise, unless they ask for something. Overall remarks that need a reply are kind "general".
- kind: "major" for substantive requests (analysis, framing, missing work), "minor" for small content changes, "typo" for spelling, grammar or formatting, "question" for questions that may need only a reply.
- Find where each comment applies in the paper by reading the .tex files in the working directory (use Grep with phrases from the comment). Reviewers often give line or page numbers from the submitted PDF, which do not match the .tex files, so go by content. "quote" must be copied exactly from the .tex file and must identify the passage. Leave file and quote empty if the comment is about the paper as a whole or you cannot find the place.
- List the comments in the order the reviewers wrote them.`;
}

export function responsePrompt({ comment, changes, current }) {
  const changeList = changes.length
    ? changes.map((c, i) => `${i + 1}. In ${c.file}${c.why ? ` (${c.why})` : ''}:\nBefore: ${c.before}\nAfter: ${c.after}`).join('\n\n')
    : 'No edits have been recorded for this comment in the app. Read the paper to see how it now handles the point.';
  return `Draft the reply to this reviewer comment for the author's response letter.

Comment ${comment.id} (${comment.reviewer}):
${comment.text}

Changes made in the paper for this comment:
${changeList}
${current?.trim() ? `\nThe author's current draft reply, to improve rather than replace:\n${current.trim()}\n` : ''}
Write only the reply text, with no heading or preamble: courteous, specific and brief (two to five sentences). Thank the reviewer once at most. Say what was changed and where (by section, not by file name). If nothing was changed, explain why politely and clearly. Plain text; no markdown.`;
}
