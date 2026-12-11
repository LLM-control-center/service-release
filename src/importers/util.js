import fs from 'node:fs';
import path from 'node:path';

// Recursively list files under `root` whose name matches `re`. Missing dirs → [].
export function walk(root, re, maxDepth = 6) {
  const out = [];
  const visit = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth) visit(full, depth + 1);
      } else if (e.isFile() && re.test(e.name)) out.push(full);
    }
  };
  visit(root, 0);
  return out;
}

export function readJsonl(file) {
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip partial line */
    }
  }
  return out;
}

// Flatten the many content shapes (string, [{type:'text',text}], input_text, parts...) into text.
export function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOf).filter(Boolean).join('\n');
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (content.type === 'tool_use') return `🔧 ${content.name}(${JSON.stringify(content.input ?? {}).slice(0, 200)})`;
    if (content.type === 'tool_result' || content.type === 'thinking' || content.type === 'redacted_thinking') return '';
    if (Array.isArray(content.parts)) return textOf(content.parts);
    if (content.content !== undefined) return textOf(content.content);
  }
  return '';
}

export const encodeId = (s) => Buffer.from(s).toString('base64url');
export const decodeId = (s) => Buffer.from(s, 'base64url').toString('utf8');

export function isInside(file, root) {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function summarize(session) {
  const { messages, ...meta } = session;
  const firstUser = messages.find((m) => m.role === 'user');
  return {
    ...meta,
    title: meta.title || (firstUser?.content || '(제목 없음)').replace(/\s+/g, ' ').slice(0, 80),
    messageCount: messages.length,
    startedAt: meta.startedAt || messages[0]?.timestamp || null,
    updatedAt: meta.updatedAt || messages[messages.length - 1]?.timestamp || null,
  };
}

// mtime-keyed parse cache so re-listing large session folders stays fast.
const cache = new Map();
export function cached(file, parse) {
  let mtime;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  const hit = cache.get(file);
  if (hit && hit.mtime === mtime) return hit.value;
  let value;
  try {
    value = parse(file);
  } catch {
    value = null;
  }
  cache.set(file, { mtime, value });
  return value;
}
