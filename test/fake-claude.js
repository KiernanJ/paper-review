#!/usr/bin/env node
// Stand-in for the `claude` command in tests: answers in Claude Code's stream-json format
// with canned replies for each mode, and logs each prompt it receives.
import fs from 'node:fs';

const args = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ args, prompt })}\n`);
  const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  out({ type: 'system', subtype: 'init', session_id: 'fake-session' });

  if (args.includes('--json-schema')) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'results shows' } }] } });
    out({
      type: 'result', subtype: 'success', is_error: false, session_id: 'fake-session', result: '',
      structured_output: { comments: [
        { id: 'R1.1', reviewer: 'Reviewer 1', text: 'Line 12: "results shows" is ungrammatical.', summary: 'Grammar in introduction', kind: 'typo', file: 'sections/intro.tex', quote: 'The results shows that', section: 'Introduction' },
        { id: 'R1.2', reviewer: 'Reviewer 1', text: 'The method section should name the approach.', summary: 'Name the approach', kind: 'minor', file: 'main.tex', quote: 'We propose a  approach', section: 'Method' },
        { id: 'R2.1', reviewer: 'Reviewer 2', text: 'Overall the paper is too long.', summary: 'Shorten the paper', kind: 'major', file: '', quote: '', section: '' },
      ] },
    });
    return;
  }

  let text;
  if (prompt.includes('[Mode: Polish')) {
    text = 'Two fixes.\n\n```edit\nfile: sections/intro.tex\ncomment: R1.1\nwhy: Subject-verb agreement\n--- find\nThe results shows that our method work well\n--- replace\nThe results show that our method works well\n```\n\n```edit\nfile: sections/intro.tex\nwhy: Wrong citation\n--- find\nwell~\\cite{a}\n--- replace\nwell~\\cite{b}\n```\n';
  } else if (prompt.includes('[Mode: Guided')) {
    text = 'Plan:\n1. Fix the article.\n2. Remove the repeated word.\n\n```edit\nfile: main.tex\ncomment: R1.2\nwhy: Article\n--- find\nWe propose a  approach\n--- replace\nWe propose an approach\n```\n\n```edit\nfile: main.tex\nwhy: Repeated word\n--- find\nfor the the problem\n--- replace\nfor the problem\n```\n';
  } else {
    text = '1. In the introduction, soften the claim.\n\n```edit\nfile: sections/intro.tex\n--- find\nPrior work exists.\n--- replace\nPrior work exists but is limited.\n```\n';
  }
  for (const chunk of text.match(/[\s\S]{1,40}/g)) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: chunk } } });
  }
  out({ type: 'result', subtype: 'success', is_error: false, session_id: 'fake-session', result: text });
});
