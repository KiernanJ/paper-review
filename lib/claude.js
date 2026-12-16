// Bridge to the local Claude Code CLI. Uses your existing Claude Code login, runs headless
// (-p), and only gives Claude read-only tools: it can read the paper but never write files.
// Changes reach the paper only as edit blocks, which the app applies in Overleaf.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const READ_ONLY_TOOLS = 'Read,Grep,Glob';

// Apps launched from Finder don't get your shell's PATH, so look where the installer puts claude.
function claudeEnv() {
  const extra = [path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), '.claude/local'), '/opt/homebrew/bin', '/usr/local/bin'];
  const current = (process.env.PATH || '').split(':');
  return { ...process.env, PATH: [...current, ...extra.filter((p) => !current.includes(p))].join(':') };
}

export function askClaude({ cwd, prompt, sessionId, model, systemPrompt, jsonSchema, addDirs = [], onEvent }) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    // Read-only, and only in the paper's folder and addDirs: anything further away would need
    // permission, which dontAsk refuses. Don't add --allowedTools here: it lifts that limit.
    '--tools', READ_ONLY_TOOLS,
    '--permission-mode', 'dontAsk',
    '--strict-mcp-config',
    // Claude runs inside a copy of the Overleaf project. Without this, a .claude/settings.json that
    // any collaborator put there could run commands on this computer.
    '--setting-sources', 'user',
  ];
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
  if (jsonSchema) args.push('--json-schema', JSON.stringify(jsonSchema));
  for (const d of addDirs) args.push('--add-dir', d);
  if (sessionId) args.push('--resume', sessionId);
  if (model) args.push('--model', model);

  const child = spawn(process.env.CLAUDE_BIN || 'claude', args, { cwd, env: claudeEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(prompt);

  let buffer = '';
  let stderr = '';
  let fullText = '';
  let finished = false;

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      handle(msg);
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  function handle(msg) {
    if (msg.type === 'system' && msg.subtype === 'init') {
      onEvent({ type: 'session', sessionId: msg.session_id });
    } else if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
      const ev = msg.event;
      if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        fullText += ev.delta.text;
        onEvent({ type: 'text', text: ev.delta.text });
      } else if (ev?.type === 'message_start' && fullText && !fullText.endsWith('\n\n')) {
        // A new assistant message after a tool call: keep paragraphs separate.
        fullText += '\n\n';
        onEvent({ type: 'text', text: '\n\n' });
      }
    } else if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
      for (const block of msg.message?.content ?? []) {
        if (block.type === 'tool_use') onEvent({ type: 'tool', name: block.name, detail: describeTool(block, cwd) });
      }
    } else if (msg.type === 'result') {
      finished = true;
      if (msg.is_error) onEvent({ type: 'error', message: msg.result || msg.subtype || 'Claude returned an error' });
      onEvent({ type: 'done', text: fullText, sessionId: msg.session_id, structured: msg.structured_output ?? null });
    }
  }

  child.on('error', (err) => {
    finished = true;
    const hint = err.code === 'ENOENT' ? ' (is Claude Code installed? Set CLAUDE_BIN to the full path of the `claude` command if it is somewhere unusual)' : '';
    onEvent({ type: 'error', message: `Could not start Claude Code: ${err.message}${hint}` });
    onEvent({ type: 'done', text: fullText });
  });

  child.on('close', (code, signal) => {
    if (finished) return;
    if (signal) {
      onEvent({ type: 'done', text: fullText, stopped: true });
      return;
    }
    const detail = stderr.trim().split('\n').slice(-5).join('\n');
    onEvent({ type: 'error', message: `Claude Code exited with code ${code}${detail ? `:\n${detail}` : ''}` });
    onEvent({ type: 'done', text: fullText });
  });

  return { stop: () => { if (!finished) child.kill('SIGTERM'); } };
}

function describeTool(block, root) {
  const input = block.input || {};
  const rel = (p) => (p && root && p.startsWith(root + '/') ? p.slice(root.length + 1) : p);
  if (block.name === 'Read') return rel(input.file_path);
  if (block.name === 'Grep') return `"${input.pattern}"${input.path ? ` in ${rel(input.path)}` : ''}`;
  if (block.name === 'Glob') return input.pattern;
  return '';
}
