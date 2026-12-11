// Session library: scans local LLM tool folders, folders the user registered,
// and uploaded export files, and exposes them as one normalized list.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeCode } from './claudeCode.js';
import { codex } from './codex.js';
import { geminiCli } from './geminiCli.js';
import { parseExportFile } from './exports.js';
import { copilotCli, parseGenericFile } from './generic.js';
import { pi, openCode } from './moreClis.js';
import { walk, cached, summarize, encodeId, decodeId, isInside } from './util.js';

export const LOCAL_SOURCES = [claudeCode, codex, geminiCli, copilotCli, openCode, pi];

// Upload: ChatGPT / Claude.ai exports, otherwise best-effort generic parse.
function parseUploadFile(file) {
  if (/\.(jsonl|ndjson)$/.test(file)) {
    const s = parseGenericFile(file);
    return [{ ...s, source: 'upload' }];
  }
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const convs = parseExportFile(data);
  if (convs.length) return convs;
  const s = parseGenericFile(file);
  return s.messages.length ? [{ ...s, source: 'upload' }] : [];
}

export class SessionLibrary {
  // customSources: () => [{ label, path }] — folders the user registered in Settings.
  constructor({ home = process.env.LLMCC_HOME || os.homedir(), importsDir, customSources = () => [] }) {
    this.home = home;
    this.importsDir = importsDir;
    this.customSources = customSources;
  }

  _root(src) {
    // Claude Code honours CLAUDE_CONFIG_DIR.
    if (src.id === 'claude-code' && process.env.CLAUDE_CONFIG_DIR && !process.env.LLMCC_HOME) {
      return path.join(process.env.CLAUDE_CONFIG_DIR, 'projects');
    }
    return src.root(this.home);
  }

  _custom() {
    return (this.customSources() || [])
      .filter((c) => c && c.path)
      .map((c, i) => ({ ...c, path: c.path.replace(/^~(?=$|\/)/, this.home), id: `custom-${i}` }));
  }

  sources() {
    const local = LOCAL_SOURCES.map((s) => {
      const root = this._root(s);
      return { id: s.id, label: s.label, path: root, found: fs.existsSync(root), kind: 'local' };
    });
    const custom = this._custom().map((c) => ({ id: c.id, label: c.label || path.basename(c.path), path: c.path, found: fs.existsSync(c.path), kind: 'custom' }));
    return [...local, ...custom, { id: 'upload', label: '업로드한 파일 (ChatGPT / Claude.ai 내보내기 등)', path: this.importsDir, found: true, kind: 'upload' }];
  }

  list({ source, q } = {}) {
    const out = [];
    for (const src of LOCAL_SOURCES) {
      if (source && source !== src.id) continue;
      for (const file of walk(this._root(src), src.pattern)) {
        const s = cached(file, src.parse);
        if (!s || !s.messages.length) continue;
        out.push({ ...summarize(s), id: encodeId(`${src.id}|${file}`) });
      }
    }
    for (const c of this._custom()) {
      if (source && source !== c.id) continue;
      for (const file of walk(c.path, /\.(json|jsonl|ndjson)$/)) {
        const s = cached(file, parseGenericFile);
        if (!s || !s.messages.length) continue;
        out.push({ ...summarize({ ...s, source: c.label || 'custom' }), id: encodeId(`custom|${file}`) });
      }
    }
    if (!source || source === 'upload' || source === 'chatgpt' || source === 'claude-ai') {
      for (const file of walk(this.importsDir, /\.(json|jsonl|ndjson)$/, 0)) {
        (cached(file, parseUploadFile) || []).forEach((s, i) => {
          if (!s.messages.length) return;
          if (source && source !== 'upload' && source !== s.source) return;
          out.push({ ...summarize(s), id: encodeId(`upload|${file}#${i}`), file: path.basename(file) });
        });
      }
    }
    let result = out;
    if (q) {
      const needle = q.toLowerCase();
      result = out.filter((s) => `${s.title} ${s.project || ''}`.toLowerCase().includes(needle));
    }
    return result.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  get(id) {
    let decoded;
    try {
      decoded = decodeId(id);
    } catch {
      return null;
    }
    const sep = decoded.indexOf('|');
    const kind = decoded.slice(0, sep);
    const rest = decoded.slice(sep + 1);
    const done = (s) => (s ? { ...s, ...summarize(s), id } : null);
    if (kind === 'upload') {
      const hash = rest.lastIndexOf('#');
      const file = rest.slice(0, hash);
      if (!isInside(file, this.importsDir)) return null;
      return done((cached(file, parseUploadFile) || [])[Number(rest.slice(hash + 1))]);
    }
    if (kind === 'custom') {
      const c = this._custom().find((x) => isInside(rest, x.path));
      if (!c) return null;
      const s = cached(rest, parseGenericFile);
      return done(s && { ...s, source: c.label || 'custom' });
    }
    const src = LOCAL_SOURCES.find((s) => s.id === kind);
    if (!src || !isInside(rest, this._root(src))) return null; // never read outside known folders
    return done(cached(rest, src.parse));
  }

  saveUpload(name, buffer) {
    const safe = path.basename(name || 'export.json').replace(/[^\w.-]/g, '_');
    const ext = /\.(jsonl|ndjson|json)$/.test(safe) ? '' : '.json';
    const file = path.join(this.importsDir, `${Date.now()}-${safe}${ext}`);
    fs.writeFileSync(file, buffer);
    let convs;
    try {
      convs = parseUploadFile(file);
    } catch {
      convs = [];
    }
    if (!convs.length) {
      fs.rmSync(file, { force: true });
      throw new Error('파일에서 대화 메시지를 찾지 못했습니다');
    }
    return { file: path.basename(file), conversations: convs.length };
  }
}
