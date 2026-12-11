// Tiny JSON-file store. Everything lives under DATA_DIR (default ./data).
// Good enough for a single local user; swap for SQLite later if needed.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { looksLikeImage } from './security.js';

export function newId(prefix = '') {
  return prefix + crypto.randomBytes(6).toString('hex');
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    // Keys and chat history: readable by this user only.
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* not supported on this file system */
    }
    fs.mkdirSync(path.join(dir, 'rooms'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'imports'), { recursive: true });
    this.listeners = [];
  }

  // Change feed for the sync engine: ('room', room) | ('room-delete', id) | ('settings', patch) | ('image', img).
  // Writes made with { silent: true } (e.g. changes arriving from other devices) are not reported.
  onChange(fn) {
    this.listeners.push(fn);
  }
  _changed(type, data, opts) {
    if (opts?.silent) return;
    for (const fn of this.listeners) fn(type, data);
  }

  _read(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8'));
    } catch {
      return fallback;
    }
  }

  _write(file, data) {
    const full = path.join(this.dir, file);
    const tmp = full + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, full);
  }

  // ---- settings (API keys, base URLs) ----
  getSettings() {
    return this._read('settings.json', {});
  }
  saveSettings(patch, opts) {
    const next = { ...this.getSettings() };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === '') delete next[k];
      else next[k] = v;
    }
    this._write('settings.json', next);
    this._changed('settings', patch, opts);
    return next;
  }

  // ---- rooms ----
  listRooms() {
    const dir = path.join(this.dir, 'rooms');
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => this._read(path.join('rooms', f), null))
      .filter(Boolean)
      .map(({ messages, ...meta }) => ({ ...meta, messageCount: messages.length }))
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }
  getRoom(id) {
    if (!/^[\w-]+$/.test(id)) return null;
    return this._read(path.join('rooms', id + '.json'), null);
  }
  saveRoom(room, opts) {
    if (!opts?.keepUpdatedAt) room.updatedAt = new Date().toISOString();
    this._write(path.join('rooms', room.id + '.json'), room);
    this._changed('room', room, opts);
    return room;
  }
  deleteRoom(id, opts) {
    if (!/^[\w-]+$/.test(id)) return;
    fs.rmSync(path.join(this.dir, 'rooms', id + '.json'), { force: true });
    this._changed('room-delete', id, opts);
  }

  // ---- pasted images (kept as files so room JSON stays small) ----
  saveImage(buf, mime) {
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[mime];
    if (!ext) throw new Error('png, jpg, gif, webp 사진만 붙일 수 있어요');
    if (!looksLikeImage(buf, mime)) throw new Error('사진 파일이 아니거나 형식이 맞지 않아요');
    const id = newId('img_') + '.' + ext;
    fs.mkdirSync(path.join(this.dir, 'images'), { recursive: true });
    fs.writeFileSync(path.join(this.dir, 'images', id), buf, { mode: 0o600 });
    this._changed('image', { id, mime });
    return { id, mime };
  }
  // Picture that came from another device keeps its id.
  writeImage(id, buf) {
    if (!/^img_[0-9a-f]+\.(png|jpg|gif|webp)$/.test(id)) return;
    // Same check as a pasted picture: synced bytes must really be that image type.
    const mime = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[id.split('.').pop()];
    if (!looksLikeImage(buf, mime)) return;
    fs.mkdirSync(path.join(this.dir, 'images'), { recursive: true });
    fs.writeFileSync(path.join(this.dir, 'images', id), buf, { mode: 0o600 });
  }
  imagePath(id) {
    if (!/^img_[0-9a-f]+\.(png|jpg|gif|webp)$/.test(id)) return null;
    const p = path.join(this.dir, 'images', id);
    return fs.existsSync(p) ? p : null;
  }
  readImage(img) {
    const p = this.imagePath(img.id);
    return p ? { mime: img.mime, data: fs.readFileSync(p).toString('base64') } : null;
  }

  // ---- uploaded exports (e.g. ChatGPT conversations.json) ----
  importsDir() {
    return path.join(this.dir, 'imports');
  }
}
