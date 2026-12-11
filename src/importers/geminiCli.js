// Gemini CLI keeps chats under ~/.gemini/tmp/<projectHash>/ — either
//  * chats/session-*.json : { sessionId, startTime, messages:[{type:'user'|'gemini', content, timestamp}] }
//  * checkpoint-*.json     : [{ role:'user'|'model', parts:[{text}] }]   (from /chat save)
import fs from 'node:fs';
import path from 'node:path';
import { textOf } from './util.js';

export function parseGeminiCli(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const raw = Array.isArray(data) ? data : data.messages || data.history || [];
  const messages = [];
  for (const m of raw) {
    const kind = m.type || m.role;
    const role = kind === 'user' ? 'user' : kind === 'gemini' || kind === 'model' ? 'assistant' : null;
    if (!role) continue;
    const content = textOf(m.content ?? m.parts).trim();
    if (content) messages.push({ role, content, timestamp: m.timestamp || null });
  }
  return {
    source: 'gemini-cli',
    project: path.basename(path.basename(path.dirname(file)) === 'chats' ? path.dirname(path.dirname(file)) : path.dirname(file)),
    startedAt: data.startTime || null,
    updatedAt: data.lastUpdated || null,
    messages,
  };
}

export const geminiCli = {
  id: 'gemini-cli',
  label: 'Gemini CLI',
  root: (home) => path.join(home, '.gemini', 'tmp'),
  pattern: /^(session-|checkpoint).*\.json$/,
  parse: parseGeminiCli,
};
