// What Claude is told. The system prompt is fixed for a conversation (Claude Code records it on
// the first message), so the rules for the current mode travel with every message instead.

// Each workspace has its own conversation, so each gets its own system prompt.
const EDIT_FORMAT = (idLine, idRule) => `You cannot edit files. You change the paper only by writing edit blocks, which the app applies in Overleaf according to the current mode. Every message from the author begins with a [Mode] section; follow the rules of the most recent one, even if earlier messages used a different mode.

Edit block format (use exactly this, one block per change):

\`\`\`edit
file: path/to/file.tex
${idLine}
why: One short sentence on why.
--- find
Exact text copied from the current file.
--- replace
The new text.
\`\`\`

Rules for edit blocks:
- "file" is the path relative to the project root. ${idRule}
- The find text must be copied exactly from the file as it is now, including LaTeX commands, and must occur only once in that file. Include enough of the sentence to make it unique, but keep it short: a sentence or two (a paragraph at most, and only where the mode allows it), never a whole section.
- To add new text, find the sentence just before where it goes and replace it with that same sentence followed by the new text.
- Keep LaTeX valid. Do not touch anything the request does not need.
- Match the paper's voice, terminology, tense and spelling variety (US or UK).`;

export const SYSTEM_PROMPTS = {
  review: `You are embedded in Paper Review, an app in which an academic author addresses peer-reviewer comments on a LaTeX paper. The author's Overleaf project is open beside you; the working directory holds a copy of its files, refreshed before each message. Read them with Read, Grep and Glob.

${EDIT_FORMAT('comment: R1.3', '"comment" is the id of the reviewer comment the change addresses; leave the line out if there is none.')}

Refer to places in the paper by file and section (for example "intro.tex, Section 1.2"). Be brief: the author is working through many comments and wants answers they can act on.`,

  draft: `You are embedded in Paper Review, in Draft mode: an academic author is revising their own LaTeX paper draft, working through a revision plan of their own tasks. There are no reviewers here. The author's Overleaf project is open beside you; the working directory holds a copy of its files, refreshed before each message. Read them with Read, Grep and Glob.

${EDIT_FORMAT('task: T3', '"task" is the id of the revision task the change works on; leave the line out if there is none.')}

You are a co-author helping with revisions: restructuring arguments, sharpening claims, drafting missing paragraphs, tightening prose, and keeping the paper consistent. Never invent results, numbers, citations or references: where the text needs one the author has not given, write a clearly marked placeholder such as \\todo{cite} or [XX]. Refer to places in the paper by file and section (for example "intro.tex, Section 1.2"). Be direct and concrete.`,
};

// Kept for anything that still imports the single prompt.
export const SYSTEM_PROMPT = SYSTEM_PROMPTS.review;

export const WORKSPACES = ['review', 'draft'];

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
Give your recommendations as a numbered list in the order they occur in the paper (follow the reading order of the files, then position within each file). For each one: where it is, what to change and why (name the reviewer comment or revision task id if there is one), then an edit block with the suggested text.
The app shows these as suggestions only; the author makes the changes in Overleaf by hand. Each edit block's find text must match the file as it is now.`,
  },
  guided: {
    label: 'Guided',
    rules: `[Mode: Guided — the app applies each step only after the author approves it]
Plan the change as a short sequence of small steps in the order they occur in the paper. Start with the plan, one line per step, numbered. Then write one edit block per step, in the same order.
Steps must not overlap: each block's find text must still be present after the earlier steps are applied. The author approves or skips each step in turn, so do not describe any step as done.`,
  },
  write: {
    label: 'Write',
    rules: `[Mode: Write — drafting; the author reviews each passage and applies the ones they want]
Draft the text the author asks for: new paragraphs, rewritten passages, restructured arguments, transitions, or a section written from notes. Rewriting whole paragraphs is fine here.
Before the blocks, say in two or three lines what you are drafting and why. Then write one edit block per passage, in paper order. A block may replace a whole paragraph, but its find text must still be copied exactly from the file and occur only once; to add a new paragraph, find the sentence before it and replace it with that sentence followed by the new paragraph. Blocks must not overlap.
The author can edit each passage before applying it, apply them in any order, or ignore them, so each block must make sense on its own. Do not describe anything as done.
Never invent results, numbers, citations or references; mark anything the author must supply with a placeholder such as \\todo{...}.`,
  },
};

export function modeRules(mode) {
  return (MODES[mode] ?? MODES.recommend).rules;
}

// Draft only: Claude can propose tasks for the author's revision plan. The author adds the
// ones they want with one click. Sent with every Draft message, after the mode rules, so it
// also reaches conversations that started before this existed.
export const TASK_BLOCK_RULES = `[Revision plan]
When the author asks you to look over the paper (or part of it) for revision points, or to add tasks or points to their plan, propose each one as a task block instead of an edit block. The app shows each as a card the author can add to the plan with one click. Format, one block per task:

\`\`\`task
kind: clarity
summary: The task in at most 10 words
file: path/to/file.tex
section: Section name or number
quote: Text copied exactly from that file, 20 to 150 characters, from the passage the task is about
---
What to do and why, in one to three sentences, written as an instruction to the author.
\`\`\`

- kind is one of: structure (moving, splitting or merging parts), content (adding or cutting material), clarity (passages that are hard to follow), style (wording and tone), figure (figures and tables), other.
- Leave file, section and quote empty if the task is about the paper as a whole. The quote must be copied exactly from the file.
- List the tasks in the order they occur in the paper. Do not repeat tasks that are already in the plan. Skip typos; the author fixes those with Polish.
- Write task blocks only when the author asks for tasks or revision points, and do not describe them as added: the author decides.`;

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

// ---------- Revision plan (Draft mode) ----------

export const TASKS_SCHEMA = {
  type: 'object',
  properties: {
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'What to do and why, in one to three sentences, written as an instruction to the author.' },
          summary: { type: 'string', description: 'The task in at most 10 words.' },
          kind: { type: 'string', enum: ['structure', 'content', 'clarity', 'style', 'figure', 'other'] },
          file: { type: 'string', description: 'The .tex file the task is about, relative to the project root; empty if it is about the whole paper.' },
          quote: { type: 'string', description: 'Text copied exactly from that file, 20 to 150 characters, from the passage the task is about; empty if none.' },
          section: { type: 'string', description: 'Section name or number the task is about, if known.' },
        },
        required: ['text', 'summary', 'kind', 'file', 'quote', 'section'],
      },
    },
  },
  required: ['tasks'],
};

export function planPrompt({ notes, sourceFiles }) {
  const sources = [];
  if (notes?.trim()) sources.push(`The author's own notes on what to revise (or feedback from co-authors):\n\n<notes>\n${notes.trim()}\n</notes>`);
  for (const f of sourceFiles ?? []) sources.push(`Read the author's revision notes in this file: ${f}`);
  const what = sources.length
    ? `Turn these notes into a revision plan: a list of concrete tasks the author can work through one at a time.\n\n${sources.join('\n\n')}`
    : 'Read the paper in the working directory and propose a revision plan: the most valuable revisions the draft needs, as concrete tasks the author can work through one at a time.';
  return `${what}

Instructions:
- One task per distinct change. Write each as an instruction ("Add a paragraph on…", "Move the definition of X before…", "Cut the repetition between…").
${sources.length ? '- Keep every point from the notes; split a note that asks for several unrelated things. Do not add tasks the notes do not ask for.' : '- Focus on what matters most: argument and structure, missing content, unclear passages, then style. At most 15 tasks. Skip typos; the author fixes those with Polish.'}
- kind: "structure" for moving, splitting or merging parts; "content" for adding or cutting material; "clarity" for passages that are hard to follow; "style" for wording and tone; "figure" for figures and tables.
- Find where each task applies by reading the .tex files (use Grep). "quote" must be copied exactly from the .tex file and identify the passage. Leave file and quote empty if the task is about the paper as a whole.
- List the tasks in the order they occur in the paper.`;
}

// ---------- Topics for the Structure view ----------

export const TOPICS_SCHEMA = {
  type: 'object',
  properties: {
    message: { type: 'string', description: "The paper's central message in one sentence of at most 35 words." },
    topics: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The topic in two to five words.' },
          keywords: { type: 'array', items: { type: 'string' }, description: '10 to 25 words or short phrases that mark a sentence as being about this topic.' },
        },
        required: ['name', 'keywords'],
      },
    },
  },
  required: ['message', 'topics'],
};

export function topicsPrompt({ current, max }) {
  const keep = current?.length
    ? `\nThe author already has these topics. Keep each one's name and place in the list unless the paper has moved away from it, and bring the keywords up to date:\n${current.map((t, i) => `${i + 1}. ${t.name}: ${t.keywords.join(', ')}`).join('\n')}\n`
    : '';
  return `Read the whole paper in the working directory, starting from the main .tex file and following \\input and \\include, and name the main topics that run through it. The app draws a map of the paper in which each sentence and paragraph is colored by topic, so the author can see where each idea appears, returns and goes missing.
${keep}
Instructions:
- Give 3 topics, or ${max} if the paper truly has ${max} distinct threads; never more than ${max}. Each should be an idea that comes up in several sections, not the subject of a single section, and together they should cover most of the paper.
- The app finds topics by matching keywords, ignoring case and simple endings (plural, -ing, -ed). Copy keywords from the paper as plain words, without LaTeX. Include the synonyms and abbreviations the paper uses.
- Choose keywords that tell the topics apart. Leave out words used all over the paper, such as its overall subject or "model", "method" and "results", unless they are part of a longer phrase. Never give the same keyword to two topics.
- Do not make topics of generic parts of a paper such as "Introduction" or "Methods".`;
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
