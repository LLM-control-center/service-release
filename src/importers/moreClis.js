// Additional coding-agent CLIs.
import fs from 'node:fs';
import path from 'node:path';
import { readJsonl, textOf } from './util.js';

const iso = (t) => (t == null ? null : typeof t === 'number' ? new Date(t).toISOString() : t);

// pi coding agent: ~/.pi/agent/sessions/--<cwd>--/<timestamp>_<uuid>.jsonl
export function parsePi(file) {
  const rows = readJsonl(file);
  const header = rows.find((r) => r.type === 'session') || {};
  const messages = [];
  let title = null;
  for (const r of rows) {
    if (r.type === 'session_info' && r.name) title = r.name;
    if (r.type !== 'message' || !r.message) continue;
    const { role, content } = r.message;
    if (role !== 'user' && role !== 'assistant') continue;
    const blocks = Array.isArray(content) ? content : [content];
    const text = blocks
      .map((b) => (b && b.type === 'toolCall' ? `🔧 ${b.name}(${JSON.stringify(b.arguments ?? {}).slice(0, 200)})` : textOf(b)))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (text) messages.push({ role, content: text, timestamp: r.timestamp || iso(r.message.timestamp) });
  }
  return { source: 'pi', title, project: header.cwd || null, startedAt: header.timestamp || null, messages };
}

export const pi = {
  id: 'pi',
  label: 'pi coding agent',
  root: (home) => path.join(home, '.pi', 'agent', 'sessions'),
  pattern: /\.jsonl$/,
  parse: parsePi,
};

// OpenCode: ~/.local/share/opencode/storage/
//   session/<projectID>/<sessionID>.json  {id,title,directory,time:{created,updated}}
//   message/<sessionID>/<messageID>.json  {id,role,time:{created}}
//   part/<messageID>/<partID>.json        {type:'text',text} | {type:'tool',tool,...}
export function parseOpenCode(sessionFile) {
  const storage = path.resolve(path.dirname(sessionFile), '..', '..');
  const s = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  const readDir = (dir) => {
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    } catch {
      return [];
    }
  };
  const msgs = readDir(path.join(storage, 'message', s.id)).sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));
  const messages = [];
  for (const m of msgs) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const parts = readDir(path.join(storage, 'part', m.id)).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const text = parts
      .map((p) => (p.type === 'text' && !p.synthetic ? p.text : p.type === 'tool' ? `🔧 ${p.tool}` : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (text) messages.push({ role: m.role, content: text, timestamp: iso(m.time?.created) });
  }
  return {
    source: 'opencode',
    title: s.title || null,
    project: s.directory || null,
    startedAt: iso(s.time?.created),
    updatedAt: iso(s.time?.updated),
    messages,
  };
}

export const openCode = {
  id: 'opencode',
  label: 'OpenCode',
  root: (home) => path.join(home, '.local', 'share', 'opencode', 'storage', 'session'),
  pattern: /\.json$/,
  parse: parseOpenCode,
};
