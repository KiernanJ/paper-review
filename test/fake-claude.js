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

  if (args.includes('--json-schema') && args[args.indexOf('--json-schema') + 1].includes('"tasks"')) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'main.tex' } }] } });
    out({
      type: 'result', subtype: 'success', is_error: false, session_id: 'fake-session', result: '',
      structured_output: { tasks: [
        { text: 'Explain how the approach works.', summary: 'Explain the approach', kind: 'content', file: 'main.tex', quote: 'We propose an approach', section: 'Method' },
        { text: 'Say what prior work lacks.', summary: 'Motivate against prior work', kind: 'clarity', file: 'sections/intro.tex', quote: 'Prior work exists.', section: 'Introduction' },
        { text: 'Add a conclusion.', summary: 'Add a conclusion', kind: 'structure', file: '', quote: '', section: '' },
      ] },
    });
    return;
  }

  if (args.includes('--json-schema') && args[args.indexOf('--json-schema') + 1].includes('"topics"')) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'main.tex' } }] } });
    out({
      type: 'result', subtype: 'success', is_error: false, session_id: 'fake-session', result: '',
      structured_output: { message: 'A few examples are enough.', topics: [
        { name: 'Prior work', keywords: ['prior work', 'noisy data'] },
        { name: 'Approach', keywords: ['approach', 'few examples'] },
      ] },
    });
    return;
  }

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
  if (prompt.includes('find the revision points')) {
    text = 'Three points, the method one first.\n\n```task\nkind: clarity\nsummary: Name the approach\nfile: main.tex\nsection: Method\nquote: We propose a  approach\n---\nSay what the approach is called and what it does.\n```\n\n```task\nkind: style\nsummary: Tone down the results claim\nfile: sections/intro.tex\nsection: Introduction\nquote: our method work well\n---\nSoften the claim until the results support it.\n```\n\n```task\nkind: structure\nsummary: Add a related-work section\nfile: \nsection: \nquote: \n---\nGive prior work its own section after the introduction.\n```\n';
  } else if (prompt.includes('[Mode: Polish')) {
    text = 'Two fixes.\n\n```edit\nfile: sections/intro.tex\ncomment: R1.1\nwhy: Subject-verb agreement\n--- find\nThe results shows that our method work well\n--- replace\nThe results show that our method works well\n```\n\n```edit\nfile: sections/intro.tex\nwhy: Wrong citation\n--- find\nwell~\\cite{a}\n--- replace\nwell~\\cite{b}\n```\n';
  } else if (prompt.includes('[Mode: Write')) {
    text = 'Two passages.\n\n```edit\nfile: main.tex\nwhy: Explain the approach\n--- find\nWe propose an approach\n--- replace\nWe propose an approach that learns from examples.\n\nIt has two stages\n```\n\n```edit\nfile: sections/intro.tex\ntask: T2\nwhy: Motivate the paper\n--- find\nPrior work exists.\n--- replace\nPrior work exists.\n\nYet none of it handles noisy data.\n```\n';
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
