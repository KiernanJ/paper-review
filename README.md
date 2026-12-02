# Paper Review

A desktop app for working through peer-review comments on a LaTeX paper. It shows Overleaf on the left
and two panels on the right: the reviewer comments, in the order they occur in the paper, and a Claude
chat that can read the paper and make changes in it.

You still work in Overleaf with your normal account, so your collaborators see every change live, and
Overleaf's history, track changes and ⌘Z all keep working.

## Setup (once)

Requires Node.js 20+ and the `claude` command (Claude Code), already logged in.

```sh
cd ~/GitHub/paper-review
npm install
npm approve-scripts electron esbuild   # only if npm says it skipped their install scripts
npm link                               # optional: adds a `paper-review` command
```

## Use

```sh
paper-review        # or: npm start
```

The first time, sign in to Overleaf in the left pane. You stay signed in between runs. Then open a project.

1. **Add the reviews.** In the *Reviewer comments* panel, press **Add**. Paste the reports, or choose the
   PDF or text file they came in, then press **Split into comments**. Claude splits the reports into
   separate comments (R1.1, R1.2, R2.1…), labels each as major, minor, typo or question, and finds the
   passage each one is about.
2. **Work in paper order.** *Paper* sorts the comments by where they fall in the paper, following
   `\input`/`\include`d files. *Reviewer* keeps the order the reviewers wrote them in. Click the 📍 link to
   jump to the passage in Overleaf. Click a comment to attach it to your next chat message.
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
  gets read-only tools (Read, Grep, Glob). It can't write files or run commands; it can only propose
  edit blocks, and the app decides what to do with them according to the mode.

## Where things are saved

Comments, replies, the chat and Claude's copy of each project are kept per Overleaf project in
`~/Library/Application Support/Paper Review/projects/<project id>/`. Nothing is added to your Overleaf
project. ⚙ → **Open data folder** shows the folder.

## How Claude is used

The app runs `claude -p` with your existing Claude Code login, so usage counts toward your normal Claude
Code usage. Choose a model in the Claude panel. **New chat** starts a fresh conversation.

## Tests

```sh
npm test
```

This runs the unit tests and an end-to-end test. The end-to-end test drives the real app against a fake
Overleaf page that uses CodeMirror 6 and Overleaf's file-tree markup, with a stand-in for `claude`. It
covers importing comments, paper order, all three modes, undo, and what Claude is told.

## Limits

- The app controls Overleaf's editor through internals Overleaf publishes for integrations such as
  Writefull. Those internals aren't a stable, documented API. If an Overleaf update breaks applying
  edits, **Show** and **Copy new text** still work, and nothing is changed by mistake: an edit is only
  applied where its exact text is found.
- To open a file, the app clicks through Overleaf's file tree, so keep the file tree visible.
- Some Google sign-ins refuse embedded browsers. If that happens, sign in to Overleaf with email and
  password or through your institution.
