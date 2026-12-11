// OpenAI Codex CLI rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
// Newer format wraps items as {type:'response_item', payload:{type:'message', role, content}};
// older format has the item at the top level.
import path from 'node:path';
import { readJsonl, textOf } from './util.js';

export function parseCodex(file) {
  const rows = readJsonl(file);
  const messages = [];
  let cwd = null;
  let startedAt = null;
  for (const r of rows) {
    const item = r.type === 'response_item' ? r.payload : r.type === 'session_meta' ? null : r;
    if (r.type === 'session_meta' && r.payload) {
      cwd = r.payload.cwd || cwd;
      startedAt = r.payload.timestamp || startedAt;
    }
    if (!item || item.type !== 'message') continue;
    if (item.role !== 'user' && item.role !== 'assistant') continue;
    const content = textOf(item.content).trim();
    if (!content || content.startsWith('<environment_context>') || content.startsWith('<user_instructions>')) continue;
    messages.push({ role: item.role, content, timestamp: r.timestamp || null });
  }
  return { source: 'codex', project: cwd || path.basename(path.dirname(file)), startedAt, messages };
}

export const codex = {
  id: 'codex',
  label: 'Codex CLI',
  root: (home) => path.join(home, '.codex', 'sessions'),
  pattern: /^rollout-.*\.jsonl$/,
  parse: parseCodex,
};
