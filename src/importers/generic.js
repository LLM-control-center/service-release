// Best-effort parser for chat logs in unknown JSON / JSONL shapes.
// Used for GitHub Copilot CLI and for any folder the user registers
// themselves (e.g. an app we don't support yet).
import fs from 'node:fs';
import path from 'node:path';
import { textOf } from './util.js';

const USER = new Set(['user', 'human', 'me', 'user.message', 'user_message', 'usermessage', 'prompt']);
const AI = new Set([
  'assistant', 'ai', 'model', 'gemini', 'bot', 'agent', 'claude', 'chatgpt', 'gpt',
  'assistant.message', 'assistant_message', 'assistantmessage', 'response',
]);

function roleOf(o) {
  const cands = [o.role, o.sender, o.author?.role, o.author, o.from, o.speaker, o.type, o.kind];
  for (const c of cands) {
    if (typeof c !== 'string') continue;
    const k = c.toLowerCase();
    if (USER.has(k)) return 'user';
    if (AI.has(k)) return 'assistant';
  }
  return null;
}

function contentOf(o) {
  for (const c of [o.content, o.text, o.message, o.parts, o.data?.content, o.data?.text, o.data?.message, o.body]) {
    const t = typeof c === 'object' && c && !Array.isArray(c) && c.role ? textOf(c.content) : textOf(c);
    if (t && t.trim()) return t.trim();
  }
  return '';
}

const tsOf = (o) => {
  const t = o.timestamp ?? o.created_at ?? o.createdAt ?? o.create_time ?? o.time?.created ?? o.date;
  if (t == null) return null;
  if (typeof t === 'number') return new Date(t < 1e12 ? t * 1000 : t).toISOString();
  return String(t);
};

// Depth-first walk; an object recognised as a message is not descended into.
export function extractMessages(data, out = [], depth = 0) {
  if (depth > 12 || data == null || typeof data !== 'object') return out;
  if (Array.isArray(data)) {
    for (const x of data) extractMessages(x, out, depth + 1);
    return out;
  }
  const role = roleOf(data);
  if (role) {
    const content = contentOf(data);
    if (content) {
      out.push({ role, content, timestamp: tsOf(data) });
      return out;
    }
  }
  // Prefer obvious message arrays first, then everything else.
  for (const key of Object.keys(data)) extractMessages(data[key], out, depth + 1);
  return out;
}

export function parseGenericFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  let messages = [];
  let meta = {};
  if (file.endsWith('.jsonl') || file.endsWith('.ndjson')) {
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        extractMessages(row, messages);
        if (!meta.cwd && (row.cwd || row.data?.cwd)) meta.cwd = row.cwd || row.data?.cwd;
      } catch {
        /* skip */
      }
    }
  } else {
    const data = JSON.parse(raw);
    extractMessages(data, messages);
    if (data && !Array.isArray(data)) meta = { title: data.title || data.name || data.summary, cwd: data.cwd || data.directory };
  }
  return {
    title: typeof meta.title === 'string' ? meta.title : null,
    project: meta.cwd || path.basename(path.dirname(file)),
    messages,
  };
}

// GitHub Copilot CLI: ~/.copilot/session-state/<id>/events.jsonl (and older *.json)
export const copilotCli = {
  id: 'copilot-cli',
  label: 'GitHub Copilot CLI',
  root: (home) => path.join(home, '.copilot', 'session-state'),
  pattern: /\.(jsonl|json)$/,
  parse: (file) => ({ ...parseGenericFile(file), source: 'copilot-cli' }),
};
