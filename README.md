# Paper Review

A desktop app for working through peer-review comments on a LaTeX paper, or revisions of your own draft.
It shows Overleaf on the left and two panels on the right: the reviewer comments (or, in Draft mode, your
revision plan), in the order they occur in the paper, and a Claude chat that can read the paper and make
changes in it.

You still work in Overleaf with your normal account, so your collaborators see every change live, and
Overleaf's history, track changes and ⌘Z all keep working.

![Overleaf's editor, the live drawing of the paper's structure, and the reviewer comments and Claude panels, side by side](docs/screenshot.png)

*A made-up paper in Split view. The editor on the left is the plain stand-in the tests use; in the app it is the
real Overleaf site.*

## Setup (once)

You need:

- **A Mac.** The app has only been tested on macOS.
- **Node.js 22.12 or newer.** Check with `node --version`; get it from [nodejs.org](https://nodejs.org).
- **Claude Code**, signed in with your own account. [Install it](https://code.claude.com/docs/en/setup), then run
  `claude` once in a terminal and sign in. If you already have it, run `claude update`.
- **An Overleaf account.** The free plan is enough.

Then, in a terminal:

```sh
git clone https://github.com/KiernanJ/paper-review.git
cd paper-review
npm install
npm start
```

The first start takes longer, because it downloads Electron. To start the app from any folder by typing
`paper-review`, run `npm link` once inside this one.

**To update**, quit the app, then run `git pull` and `npm install` in the same folder. Your comments, plans and
chats are kept elsewhere, so updating doesn't touch them.

## Before you use it on a paper

- **The paper and the reviews are sent to Anthropic**, through your own Claude account, whenever you ask Claude
  for something. Check that your co-authors, and any journal, funder or data agreement, allow that. Don't use
  it for papers you are *reviewing*: journals usually treat those as confidential.
- **Check what Claude writes.** It can be wrong about your field, your results and the literature.
- **Everyone uses their own accounts.** Nothing in the app is shared between people except the paper itself, in Overleaf.

## Use

The first time, sign in to Overleaf in the left pane. You stay signed in between runs. Then open a project.

1. **Add the reviews.** In the *Reviewer comments* panel, press **Add**. Paste the reports, or choose the
   PDF or text file they came in, then press **Split into comments**. Claude splits the reports into
   separate comments (R1.1, R1.2, R2.1…), labels each as major, minor, typo or question, and finds the
   passage each one is about.
2. **Work in paper order.** *Paper* sorts the comments by where they fall in the paper, following
   `\input`/`\include`d files. *Reviewer* keeps the order the reviewers wrote them in. The type list
   (*All types*, *Major*, *Typo*…) shows one kind of comment at a time. Click the 📍 link to jump to the
   passage in Overleaf. Click a comment to attach it to your next chat message. **Remove** takes a comment
   off the list. **Clear** removes several at once: the closed ones, the ones the filters show, or all of them.
3. **Ask Claude**, in one of three modes:

   | Mode | What Claude may do | Enforced by the app |
   |---|---|---|
   | **Polish** | Fix grammar, spelling, punctuation and small slips. Fixes are applied in Overleaf immediately. Each one can be undone, or use **Undo all**. | Rejects any edit that changes math, a citation, a reference, a label or a number, or that rewrites more than a few words. |
   | **Recommend** | Suggest changes in the order they occur in the paper. You make them in Overleaf yourself. | Suggestions have **Show in Overleaf**, **Copy new text** and **Done**, and no apply button. |
   | **Guided** | Plan a change as numbered steps. Each step is applied only after you press **Approve & apply**. You can **Edit** the new text first, or **Skip** the step. | Only the next undecided step can be approved. Later steps stay locked. |

   A message's mode is fixed when you send it. Switching modes later doesn't add an apply button to an
   old Recommend answer.
4. **Write the replies.** Under each comment, **Reply** holds your answer for the response letter.
   **Draft with Claude** writes one from the comment and the edits applied for it. Set each comment to
   *Done* or *Won't change*. **Export** saves the response letter as LaTeX (`.tex`) or Markdown (`.md`).

## Draft mode

Press **Draft** in the top bar to revise your own draft. You don't need reviewer comments for this.
**Review** switches back. The app remembers the choice for each project.

1. **Make a revision plan.** The top panel becomes *Revision plan*. Press **Add** and paste your own
   notes on what to change, or your co-authors' feedback, then press **Plan with Claude**. Claude turns
   them into tasks (T1, T2…) and finds where each one applies. Leave the box empty and Claude reads the
   draft and suggests a plan itself. **Add as one task** adds your text without asking Claude.
2. **Work through the tasks** in paper order, as with comments. Set each one to *To do*, *Done* or
   *Dropped*, and keep **Notes** on it. Click a task to attach it to your next message. The type list shows
   one kind of task at a time: *Structure*, *Content*, *Clarity*, *Style*, *Figure* or *Other*. **Remove**
   takes a task off the plan. **Clear** removes *Claude's suggestions* (tasks Claude proposed by reading the
   paper, but not the ones from your notes or that you typed), the done and dropped tasks, the ones the
   filters show, or the whole plan.
3. **Draft with Claude.** Draft mode has a fourth chat mode, **Write**:

   | Mode | What Claude may do | Enforced by the app |
   |---|---|---|
   | **Write** | Draft new or rewritten passages, whole paragraphs if needed: a missing paragraph, a rewrite of the selected text, the next paragraph after it. | Nothing changes until you press **Apply** on a passage. You can **Edit** it first, apply passages in any order, and **Undo** each one. |

   Polish, Recommend and Guided work as in Review mode. Quick actions: **Find revision points**,
   **Draft T3**, **Rewrite selection**, **Continue from here**, **Review the plan** and **Critique this section**.

   **Find revision points** has Claude read the paper and propose tasks, shown in the chat as cards. Nothing
   is added until you press **Add to plan** on a card, or **Add all**. You can also just ask, for example
   "look over Section 3 and add revision points", and Claude answers with the same cards. Claude is told never to make
   up results, numbers or citations. Where one is needed, it leaves a placeholder such as `\todo{cite}`.
4. **Export** saves a revision log (Markdown): each task by status, with your notes and the edits applied.

Draft mode has its own chat with Claude, separate from the one in Review mode. Switching modes doesn't
lose either one.

## See the paper's structure

**Overleaf | Split | Structure** in the top bar chooses what the left side shows. *Split* puts a live drawing
of the paper beside the editor, and *Structure* gives it the whole space. Both work in Review and Draft.

The drawing is a skeleton: the spine is the paper, each rib a section or subsection, each circle a paragraph
(larger when it has more sentences), and each dot under it a sentence. Paragraphs run outward from the spine.
A hollow circle is a section with no paragraphs: dashed if nothing is written yet, solid if it holds only
figures, tables or equations. Curves join paragraphs in different sections:

- **Solid**: they share distinctive wording. Hover over a paragraph to see which words.
- **Dashed**: a cross-reference, such as `\ref` or `\cref`.

It follows the file open in Overleaf and redraws a second or two after you type, without calling Claude. Changes
your co-authors make in other files appear after the next **Sync**. The paragraph your cursor is in is ringed. Click a
paragraph or heading to select it in Overleaf, which also attaches it to your next message to Claude.

Move around it like a map: scroll or drag to go anywhere, and pinch or ⌘-scroll to zoom in on the point under the
cursor. With the drawing selected, the arrow keys move, **+** and **−** zoom, and **0** goes back to the start, as
**Fit** does. The view stays where you put it while you type.

**Find topics with Claude** has Claude read the paper once and name three or four topics, with the words that
mark each. The app then colors paragraphs and sentences by those words, so colors also follow your typing.
Click a topic in the legend to see only that one. **Edit topics** changes the names and words, and **Update topics**
asks Claude again, keeping the topics you have where they still fit. **Export** saves the figure as PNG or SVG,
with the paper's title, its central message and the legend.

Shortcuts, which work even while typing in Overleaf:

- **⌘⇧J**: polish the text selected in Overleaf.
- **⌘⇧K**: jump to the chat box.

The text selected in Overleaf is attached to your message automatically. Click × on the 📎 chip to leave
it out.

## How it connects to Overleaf

- **Viewing.** Overleaf runs in a browser pane inside the app, with its own saved sign-in. It is the
  real Overleaf site, not a copy. If you use a self-hosted Overleaf, set its address under ⚙.
- **Reading.** Before each Claude message, the app downloads the project as a zip through your Overleaf
  session, at most once every 45 seconds. It also copies in the file open in the editor, so Claude
  always sees your latest text. This works on Overleaf's free plan; no git sync is needed.
- **Editing.** Edits go through Overleaf's own editor, as if you had typed them. An edit is refused if
  its text has changed, appears more than once, or the project is view-only for you. Claude itself only
  gets read-only tools (Read, Grep, Glob), and only for its copy of the paper and the reviews you added. It
  can't write files or run commands; it can only propose edit blocks, and the app decides what to do with
  them according to the mode.
- **Shared projects.** Claude Code settings inside an Overleaf project are ignored, so a collaborator's file
  can't make anything run on your computer.

## Where things are saved

Comments, replies, the revision plan, the topics, both chats and Claude's copy of each project are kept per Overleaf project in
`~/Library/Application Support/Paper Review/projects/<project id>/`. Nothing is added to your Overleaf
project. ⚙ → **Open data folder** shows the folder. Claude Code also keeps its own record of each conversation,
in `~/.claude/projects/`.

## How Claude is used

The app runs `claude -p` with your existing Claude Code login, so usage counts toward your normal Claude
Code usage. Choose a model in the Claude panel. **New chat** starts a fresh conversation.

## If something goes wrong

- **"Could not start Claude Code"**: the app can't find `claude`. Check that `claude --version` works in a terminal.
  If it is installed somewhere unusual, start the app with `CLAUDE_BIN=/full/path/to/claude npm start`.
- **Claude says you're not logged in, or your sign-in has expired**: run `claude auth login` in a terminal, then try again.
- **Comments don't link to the right passage, or Claude has old text**: press **Sync**.
- **An edit can't be applied**: see *Limits* below. **Copy new text** always works.
- **Anything else**: [open an issue](https://github.com/KiernanJ/paper-review/issues) with what you did and what you
  saw. Issues are public, so leave out text from unpublished papers and reviews.

## Tests

```sh
npm test
```

This runs the unit tests and an end-to-end test. The end-to-end test drives the real app against a fake
Overleaf page that uses CodeMirror 6 and Overleaf's file-tree markup, with a stand-in for `claude`. It
covers importing comments, paper order, all four modes, undo, Draft mode's plan and separate chat, the
live Structure view, and what Claude is told.

## Limits

- The app controls Overleaf's editor through internals Overleaf publishes for integrations such as
  Writefull. Those internals aren't a stable, documented API. If an Overleaf update breaks applying
  edits, **Show** and **Copy new text** still work, and nothing is changed by mistake: an edit is only
  applied where its exact text is found.
- Structure links and colors come from matching words, so treat them as hints: two paragraphs can make the
  same point in different words and not be joined. Text hidden inside your own LaTeX macros isn't counted.
- To open a file, the app clicks through Overleaf's file tree, so keep the file tree visible.
- Some Google sign-ins refuse embedded browsers. If that happens, sign in to Overleaf with email and
  password or through your institution.
