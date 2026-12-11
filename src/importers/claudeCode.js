// Claude Code stores each session as JSONL under ~/.claude/projects/<project>/<sessionId>.jsonl
import path from 'node:path';
import { readJsonl, textOf } from './util.js';

export function parseClaudeCode(file) {
  const rows = readJsonl(file);
  const messages = [];
  let cwd = null;
  let title = null;
  for (const r of rows) {
    if (r.type === 'summary' && r.summary) title = title || r.summary;
    if (r.cwd) cwd = cwd || r.cwd;
    if ((r.type !== 'user' && r.type !== 'assistant') || !r.message) continue;
    if (r.isMeta || r.isSidechain) continue;
    const content = textOf(r.message.content).trim();
    if (!content) continue; // tool results / thinking only
    if (/^<(command-|local-command|system-reminder)/.test(content)) continue;
    messages.push({ role: r.message.role || r.type, content, timestamp: r.timestamp || null });
  }
  return {
    source: 'claude-code',
    title,
    project: cwd || path.basename(path.dirname(file)),
    messages,
  };
}

export const claudeCode = {
  id: 'claude-code',
  label: 'Claude Code',
  root: (home) => path.join(home, '.claude', 'projects'),
  pattern: /\.jsonl$/,
  parse: parseClaudeCode,
};
