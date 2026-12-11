// Local-first sync engine.
//
// Every device keeps the full data in its own Store. Local changes become
// small "records" (key, hybrid-logical-clock time, value). Records are
// encrypted on this device, sent to the relay, and pulled by the account's
// other devices. Merging is a last-writer-wins map per key (a CRDT), so
// edits made offline or at the same time on two devices merge on their own:
//   room/<id>/f/<field>   one room setting (title, topic, participants, …)
//   room/<id>/m/<msgId>   one message (add / edit / delete)
//   room/<id>             room deleted (tombstone)
//   setting/<KEY>         a synced setting (API keys only if the user opts in)
//   image/<id>            a pasted picture
//   session/<dev>/<id>    a CLI / app session snapshot uploaded by the device that has it
// The record format and protocol are in docs/sync-protocol.md so a mobile app
// can implement the same thing.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { deriveKeys, randomSalt, newMasterKey, wrapKey, unwrapKey, encryptBatch, decryptBatch, KDF_DEFAULT } from './crypto.js';

export const SECRET_SETTING_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'HF_TOKEN'];
// Paths and local server addresses differ per device, so they never sync.
export const SHARED_SETTING_KEYS = ['OPENAI_BASE_URL'];

const ROOM_SKIP_FIELDS = new Set(['id', 'messages', 'updatedAt']);
const hash = (v) => crypto.createHash('sha1').update(JSON.stringify(v ?? null)).digest('base64url');
const opId = () => 'op_' + crypto.randomBytes(12).toString('base64url');
const BATCH_BYTES = 2 * 1024 * 1024;
const FIELD_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const MSG_ID_RE = /^[\w-]{1,80}$/;

// Plain http only where the network itself is private/encrypted: this machine,
// a home LAN, or Tailscale (100.64.0.0/10, *.ts.net). Anything else needs https,
// because the login key and device token travel in request headers/bodies.
export function checkRelayUrl(server) {
  let u;
  try {
    u = new URL(String(server));
  } catch {
    throw new Error('중계 서버 주소가 올바르지 않아요');
  }
  if (u.protocol === 'https:') return;
  if (u.protocol !== 'http:') throw new Error('중계 서버 주소는 http:// 또는 https:// 로 시작해야 해요');
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const ip4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)?.slice(1).map(Number);
  const privateHost =
    h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.ts.net') || !h.includes('.') ||
    (ip4 && (ip4[0] === 127 || ip4[0] === 10 || (ip4[0] === 192 && ip4[1] === 168) || (ip4[0] === 172 && ip4[1] >= 16 && ip4[1] <= 31) || (ip4[0] === 100 && ip4[1] >= 64 && ip4[1] <= 127))) ||
    /^f[cd]/.test(h);
  if (!privateHost) throw new Error('인터넷에 열린 중계 서버는 https:// 주소만 쓸 수 있어요 (Tailscale·집 네트워크 주소는 http도 돼요)');
}
const SESSION_BYTES = 1500 * 1024;
const SESSIONS_PER_TICK = 25;

export class SyncEngine {
  constructor({ store, dir, fetchImpl = globalThis.fetch, deviceName = os.hostname(), localSessions = null, onRemoteChange = () => {}, kdf = KDF_DEFAULT, live = true }) {
    this.store = store;
    this.dir = dir;
    this.fetch = fetchImpl;
    this.deviceName = deviceName;
    this.localSessions = localSessions; // { list(), get(id) } — the device's session library
    this.onRemoteChange = onRemoteChange; // ({ rooms:Set, settings:bool, sessions:bool })
    this.kdf = kdf;
    this.live = live;
    fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    this.account = this._read('account.json', null);
    this.state = this._read('state.json', { cursor: 0, clocks: {}, shadow: {}, sessionSig: {} });
    this.outbox = this._read('outbox.json', {}); // key -> record (latest wins)
    this.status = { lastSyncAt: null, lastError: null, syncing: false, changedAt: null };
    this.hlc = { ms: 0, c: 0 };
    this._mk = this.account ? Buffer.from(this.account.masterKey, 'base64url') : null;
    store.onChange((type, data) => this._local(type, data));
    if (this.account && live) this.start();
  }

  // ---------- persistence ----------
  _read(f, fb) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
    } catch {
      return fb;
    }
  }
  _write(f, data) {
    const full = path.join(this.dir, f);
    fs.writeFileSync(full + '.tmp', JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(full + '.tmp', full);
  }
  _saveState() {
    this._write('state.json', this.state);
    this._write('outbox.json', this.outbox);
  }

  // ---------- account ----------
  get signedIn() {
    return !!this.account;
  }
  get options() {
    return { secrets: false, sessions: true, ...(this.account?.options || {}) };
  }

  async _call(method, url, body, token = this.account?.token) {
    const res = await this.fetch(new URL(url, this.account?.server || this._server).toString(), {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `중계 서버 오류 (${res.status})`), { status: res.status });
    return data;
  }

  async signUp(opts) {
    return this._signIn({ ...opts, create: true });
  }
  async logIn(opts) {
    return this._signIn({ ...opts, create: false });
  }
  _minIter() {
    return Math.min(100000, this.kdf.iter);
  }

  async _signIn({ server, username, password, create, deviceName, invite }) {
    if (this.account) throw new Error('이미 로그인되어 있어요');
    if (deviceName && String(deviceName).trim()) this.deviceName = String(deviceName).trim().slice(0, 60);
    if (!server || !username || !password) throw new Error('서버 주소, 아이디, 비밀번호를 모두 넣어 주세요');
    if (create) checkPassword(password);
    checkRelayUrl(server);
    this._server = String(server).replace(/\/+$/, '') + '/';
    let session, mk;
    if (create) {
      const salt = randomSalt();
      const { authKey, kek } = deriveKeys(password, salt, this.kdf);
      mk = newMasterKey();
      session = await this._call('POST', 'v1/accounts', { username, authKey, salt, kdf: this.kdf, wrappedKey: wrapKey(kek, mk), deviceName: this.deviceName, invite: invite || undefined }, null);
    } else {
      const { salt, kdf } = await this._call('GET', `v1/accounts/${encodeURIComponent(username)}/salt`, null, null);
      // A hostile relay could ask for a cheap derivation to make the authKey easy to brute-force.
      if (kdf?.alg !== 'pbkdf2-sha256' || !(kdf.iter >= this._minIter())) throw new Error('중계 서버가 안전하지 않은 키 설정을 보냈어요. 주소를 확인해 주세요');
      const { authKey, kek } = deriveKeys(password, salt, kdf);
      session = await this._call('POST', 'v1/sessions', { username, authKey, deviceName: this.deviceName }, null);
      mk = unwrapKey(kek, session.wrappedKey);
    }
    this.account = {
      server: this._server,
      username: String(username).trim().toLowerCase(),
      accountId: session.accountId,
      deviceId: session.deviceId,
      deviceName: this.deviceName,
      token: session.token,
      keyEpoch: session.keyEpoch || 1,
      masterKey: mk.toString('base64url'),
      options: {},
    };
    this._mk = mk;
    this._write('account.json', this.account);
    // Fresh start for this account: everything local is offered once, then merged.
    this.state = { cursor: 0, clocks: {}, shadow: {}, sessionSig: {} };
    this.outbox = {};
    this.scanAll();
    if (this.live) this.start();
    await this.syncNow().catch(() => {});
    return this.info();
  }

  async logOut() {
    this.stop();
    if (this.account) await this._call('DELETE', 'v1/sessions/current').catch(() => {});
    this.account = null;
    this._mk = null;
    fs.rmSync(path.join(this.dir, 'account.json'), { force: true });
    // Local data stays on this device (local-first); only the link is removed.
    this.state = { cursor: 0, clocks: {}, shadow: {}, sessionSig: {} };
    this.outbox = {};
    this._saveState();
    fs.rmSync(path.join(this.dir, 'sessions'), { recursive: true, force: true });
    fs.mkdirSync(path.join(this.dir, 'sessions'), { recursive: true });
    return { ok: true };
  }

  // New password → new salt, new login key and a brand-new account key. The
  // relay clears the log encrypted with the old key and logs out the other
  // devices; this device re-uploads everything. Other devices log in again
  // with the new password and merge their local data back in.
  async changePassword({ password, newPassword }) {
    if (!this.account) throw new Error('로그인이 필요해요');
    checkPassword(newPassword);
    const { salt, kdf } = await this._call('GET', `v1/accounts/${encodeURIComponent(this.account.username)}/salt`, null, null);
    const old = deriveKeys(password, salt, kdf);
    const newSalt = randomSalt();
    const next = deriveKeys(newPassword, newSalt, this.kdf);
    const mk = newMasterKey();
    this.stop();
    let r;
    try {
      r = await this._call('POST', 'v1/account/password', { authKey: old.authKey, newAuthKey: next.authKey, newSalt, newKdf: this.kdf, newWrappedKey: wrapKey(next.kek, mk) });
    } finally {
      if (this.live && !r) this.start();
    }
    this._mk = mk;
    Object.assign(this.account, { masterKey: mk.toString('base64url'), keyEpoch: r.keyEpoch });
    this._write('account.json', this.account);
    this.state = { cursor: r.cursor, clocks: this.state.clocks, shadow: {}, sessionSig: {} };
    this.outbox = {};
    this.scanAll();
    if (this.live) this.start();
    await this.syncNow().catch(() => {});
    return this.info();
  }

  setOptions(patch) {
    if (!this.account) throw new Error('로그인이 필요해요');
    const before = this.options;
    for (const k of ['secrets', 'sessions']) if (typeof patch[k] === 'boolean') this.account.options[k] = patch[k];
    this._write('account.json', this.account);
    if (!before.secrets && this.options.secrets) this._scanSettings();
    this._schedulePush();
    return this.options;
  }

  async devices() {
    return (await this._call('GET', 'v1/devices')).devices;
  }
  async removeDevice(id) {
    return this._call('DELETE', `v1/devices/${encodeURIComponent(id)}`);
  }

  info() {
    if (!this.account) return { signedIn: false };
    const { server, username, deviceId, deviceName } = this.account;
    return { signedIn: true, server, username, deviceId, deviceName, options: this.options, pending: Object.keys(this.outbox).length, cursor: this.state.cursor, ...this.status };
  }

  // ---------- clock ----------
  _tick() {
    const now = Date.now();
    if (now > this.hlc.ms) this.hlc = { ms: now, c: 0 };
    else this.hlc.c++;
    return this._fmt(this.hlc);
  }
  _fmt({ ms, c }) {
    return `${ms.toString(36).padStart(9, '0')}.${c.toString(36).padStart(4, '0')}.${this.account?.deviceId || 'local'}`;
  }
  _observe(t) {
    const [ms36, c36] = String(t).split('.');
    const ms = parseInt(ms36, 36);
    const c = parseInt(c36, 36);
    if (ms > this.hlc.ms || (ms === this.hlc.ms && c > this.hlc.c)) this.hlc = { ms, c };
  }

  // ---------- local changes → records ----------
  _put(k, v, del = false) {
    const h = del ? 'del' : hash(v);
    if (this.state.shadow[k] === h) return;
    const t = this._tick();
    this.state.shadow[k] = h;
    this.state.clocks[k] = t;
    this.outbox[k] = del ? { k, t, del: true } : { k, t, v };
  }

  _local(type, data) {
    if (!this.account) return;
    if (type === 'room') this._scanRoom(data);
    else if (type === 'room-delete') {
      for (const k of Object.keys(this.state.shadow)) if (k.startsWith(`room/${data}/`)) delete this.state.shadow[k];
      this._put(`room/${data}`, null, true);
    } else if (type === 'settings') this._scanSettings(Object.keys(data));
    else return;
    this._saveState();
    this._schedulePush();
  }

  _scanRoom(room) {
    const base = `room/${room.id}`;
    if (this.state.shadow[base] === 'del') delete this.state.shadow[base]; // re-created
    for (const [f, v] of Object.entries(room)) if (!ROOM_SKIP_FIELDS.has(f)) this._put(`${base}/f/${f}`, v);
    const seen = new Set();
    for (const m of room.messages || []) {
      const k = `${base}/m/${m.id}`;
      seen.add(k);
      this._put(k, m);
      for (const img of m.images || []) this._scanImage(img);
    }
    for (const k of Object.keys(this.state.shadow)) {
      if (k.startsWith(`${base}/m/`) && !seen.has(k) && this.state.shadow[k] !== 'del') this._put(k, null, true);
    }
  }

  _scanImage(img) {
    const k = `image/${img.id}`;
    if (this.state.shadow[k]) return;
    const data = this.store.readImage(img);
    if (data) this._put(k, data);
  }

  _syncedSettingKeys() {
    return [...SHARED_SETTING_KEYS, ...(this.options.secrets ? SECRET_SETTING_KEYS : [])];
  }
  _scanSettings(keys) {
    const s = this.store.getSettings();
    for (const key of keys || this._syncedSettingKeys()) {
      if (!this._syncedSettingKeys().includes(key)) continue;
      const k = `setting/${key}`;
      // A key this device never had must not erase another device's value.
      if (s[key] == null && !this.state.shadow[k]) continue;
      this._put(k, s[key] ?? null);
    }
  }

  scanAll() {
    for (const meta of this.store.listRooms()) {
      const room = this.store.getRoom(meta.id);
      if (room) this._scanRoom(room);
    }
    this._scanSettings();
    this._saveState();
  }

  // Upload this device's CLI/app sessions (a few per tick, only changed ones).
  _scanSessions() {
    if (!this.account || !this.options.sessions || !this.localSessions) return 0;
    let n = 0;
    for (const s of this.localSessions.list()) {
      const sig = `${s.updatedAt}|${s.messageCount}`;
      const key = `session/${this.account.deviceId}/${hash(s.id)}`;
      if (this.state.sessionSig[key] === sig) continue;
      if (n++ >= SESSIONS_PER_TICK) break;
      const full = this.localSessions.get(s.id);
      if (!full) continue;
      this.state.sessionSig[key] = sig;
      this._put(key, trimSession({ ...full, device: this.account.deviceName }));
    }
    if (n) this._saveState();
    return n;
  }

  // ---------- remote records → local data ----------
  _apply(records) {
    const touched = { rooms: new Set(), deleted: new Set(), settings: false, sessions: false };
    const rooms = new Map();
    const room = (id) => {
      if (!rooms.has(id)) rooms.set(id, this.store.getRoom(id) || { id, messages: [], participants: [] });
      return rooms.get(id);
    };
    const settings = {};
    for (const r of records) {
      if (!r || typeof r.k !== 'string' || typeof r.t !== 'string' || !/^[0-9a-z]{9}\.[0-9a-z]{4}\.[\w-]+$/.test(r.t)) continue;
      // Ignore clocks more than a day ahead, so one device with a wrong clock can't win every edit forever.
      if (parseInt(r.t, 36) > Date.now() + 864e5) continue;
      this._observe(r.t);
      const cur = this.state.clocks[r.k];
      if (cur && cur >= r.t) continue; // we already have something as new or newer
      const parts = r.k.split('/');
      if (parts[0] === 'room') {
        const id = parts[1];
        if (!/^[\w-]+$/.test(id)) continue;
        const tomb = this.state.clocks[`room/${id}`];
        if (parts.length > 2 && tomb && this.state.shadow[`room/${id}`] === 'del' && tomb > r.t) continue; // edit older than the delete
        if (parts.length === 2) {
          if (!r.del) continue;
          rooms.delete(id);
          touched.deleted.add(id);
          touched.rooms.delete(id);
          for (const k of Object.keys(this.state.shadow)) if (k.startsWith(`room/${id}/`)) delete this.state.shadow[k];
        } else {
          if (touched.deleted.has(id)) touched.deleted.delete(id);
          if (parts.length !== 4 || (parts[2] === 'f' && (!FIELD_RE.test(parts[3]) || ROOM_SKIP_FIELDS.has(parts[3]))) || (parts[2] === 'm' && !MSG_ID_RE.test(parts[3])) || !['f', 'm'].includes(parts[2])) continue;
          if (parts[2] === 'm' && !r.del && (!r.v || typeof r.v !== 'object' || r.v.id !== parts[3])) continue;
          const rm = room(id);
          if (parts[2] === 'f') rm[parts[3]] = r.v;
          if (parts[2] === 'm') {
            const i = rm.messages.findIndex((m) => m.id === parts[3]);
            if (r.del) i >= 0 && rm.messages.splice(i, 1);
            else if (i >= 0) rm.messages[i] = r.v;
            else rm.messages.push(r.v);
          }
          touched.rooms.add(id);
        }
      } else if (parts[0] === 'setting') {
        if (!this._syncedSettingKeys().includes(parts[1]) || (!r.del && r.v != null && typeof r.v !== 'string')) continue; // opted out: ignore, and don't record the clock
        settings[parts[1]] = r.del ? null : r.v;
        touched.settings = true;
      } else if (parts[0] === 'image') {
        if (!r.del && typeof r.v?.data === 'string') this.store.writeImage(parts[1], Buffer.from(r.v.data, 'base64'));
      } else if (parts[0] === 'session') {
        if (parts[1] === this.account.deviceId || parts.length !== 3 || !r.v || typeof r.v !== 'object') continue;
        const f = path.join(this.dir, 'sessions', `${parts[1]}__${parts[2]}.json`.replace(/[^\w.-]/g, '_'));
        if (r.del) fs.rmSync(f, { force: true });
        else fs.writeFileSync(f, JSON.stringify(r.v), { mode: 0o600 });
        touched.sessions = true;
      } else continue;
      this.state.clocks[r.k] = r.t;
      this.state.shadow[r.k] = r.del ? 'del' : hash(r.v);
      if (this.outbox[r.k] && this.outbox[r.k].t < r.t) delete this.outbox[r.k];
    }
    for (const id of touched.deleted) this.store.deleteRoom(id, { silent: true });
    for (const [, rm] of rooms) {
      if (!touched.rooms.has(rm.id)) continue;
      rm.messages.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id)));
      rm.title ??= '대화방';
      rm.updatedAt = rm.messages.at(-1)?.createdAt || new Date().toISOString();
      this.store.saveRoom(rm, { silent: true, keepUpdatedAt: true });
    }
    if (touched.settings) this.store.saveSettings(settings, { silent: true });
    return touched;
  }

  remoteSessions() {
    const out = [];
    for (const f of fs.readdirSync(path.join(this.dir, 'sessions'))) {
      if (!f.endsWith('.json')) continue;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(this.dir, 'sessions', f), 'utf8'));
        out.push({ ...s, id: 'r_' + f.slice(0, -5) });
      } catch {}
    }
    return out;
  }
  remoteSession(id) {
    const f = String(id).replace(/^r_/, '');
    if (!/^[\w.-]+$/.test(f)) return null;
    try {
      return { ...JSON.parse(fs.readFileSync(path.join(this.dir, 'sessions', f + '.json'), 'utf8')), id };
    } catch {
      return null;
    }
  }

  // ---------- network ----------
  async push() {
    const recs = Object.values(this.outbox);
    if (!recs.length) return 0;
    const batches = [];
    let cur = [];
    let size = 0;
    for (const r of recs) {
      const n = JSON.stringify(r).length;
      if (cur.length && size + n > BATCH_BYTES) {
        batches.push(cur);
        cur = [];
        size = 0;
      }
      cur.push(r);
      size += n;
    }
    if (cur.length) batches.push(cur);
    for (const b of batches) {
      await this._call('POST', 'v1/ops', { keyEpoch: this.account.keyEpoch || 1, ops: [{ id: opId(), blob: encryptBatch(this._mk, this.account.accountId, b) }] });
      for (const r of b) if (this.outbox[r.k]?.t === r.t) delete this.outbox[r.k];
      this._saveState();
    }
    return recs.length;
  }

  async pull({ wait = 0 } = {}) {
    let total = { rooms: new Set(), settings: false, sessions: false, deleted: new Set() };
    let more = true;
    let w = wait;
    while (more) {
      const page = await this._call('GET', `v1/ops?after=${this.state.cursor}${w ? `&wait=${w}` : ''}`);
      w = 0;
      if (page.keyEpoch && page.keyEpoch !== (this.account.keyEpoch || 1)) {
        throw Object.assign(new Error('다른 기기에서 비밀번호를 바꿨어요. 새 비밀번호로 다시 로그인해 주세요'), { status: 401 });
      }
      // The relay's deviceId label isn't trusted: own records are skipped by their clocks anyway.
      for (const op of page.ops) {
        {
          let recs;
          try {
            recs = decryptBatch(this._mk, this.account.accountId, op.blob);
            if (!Array.isArray(recs)) recs = [];
          } catch {
            recs = []; // unreadable (wrong key / corrupted): skip rather than block sync
          }
          const t = this._apply(recs);
          t.rooms.forEach((x) => total.rooms.add(x));
          t.deleted.forEach((x) => total.deleted.add(x));
          total.settings ||= t.settings;
          total.sessions ||= t.sessions;
        }
        this.state.cursor = Math.max(this.state.cursor, op.seq);
      }
      more = page.more;
      this._saveState();
    }
    if (total.rooms.size || total.deleted.size || total.settings || total.sessions) {
      this.status.changedAt = new Date().toISOString();
      this.onRemoteChange(total);
    }
    return total;
  }

  async syncNow() {
    if (!this.account) throw new Error('로그인이 필요해요');
    if (this._running) return this._running;
    this.status.syncing = true;
    this._running = (async () => {
      try {
        this._scanSessions();
        await this.push();
        await this.pull();
        await this.push(); // anything that was queued meanwhile
        this.status.lastSyncAt = new Date().toISOString();
        this.status.lastError = null;
      } catch (err) {
        this.status.lastError = err.message;
        if (err.status === 401 && !/비밀번호를 바꿨어요/.test(err.message)) this.status.lastError = '이 기기의 로그인이 끊겼어요. 다시 로그인해 주세요';
        throw err;
      } finally {
        this.status.syncing = false;
        this._running = null;
      }
    })();
    return this._running;
  }

  _schedulePush() {
    if (!this.live || !this.account) return;
    clearTimeout(this._pushTimer);
    this._pushTimer = setTimeout(() => this.syncNow().catch(() => {}), 800);
    this._pushTimer.unref?.();
  }

  // Background: long-poll the relay so other devices' changes show up within a
  // second or two; full sync (incl. session upload) every 30s.
  start() {
    if (this._loop) return;
    this._loop = true;
    const poll = async () => {
      while (this._loop && this.account) {
        try {
          await this.pull({ wait: 25 });
        } catch {
          await new Promise((r) => setTimeout(r, 10000).unref?.());
        }
      }
    };
    poll();
    this._timer = setInterval(() => this.syncNow().catch(() => {}), 30000);
    this._timer.unref?.();
    this.syncNow().catch(() => {});
  }
  stop() {
    this._loop = false;
    clearInterval(this._timer);
    clearTimeout(this._pushTimer);
  }
}

// Keep one session record under ~1.5MB: long messages are cut and the oldest
// messages dropped first. The full log stays on the device that has it.
function trimSession(s) {
  const messages = (s.messages || []).map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 20000), timestamp: m.timestamp }));
  let size = messages.reduce((n, m) => n + m.content.length + 60, 0);
  let dropped = 0;
  while (size > SESSION_BYTES && messages.length > 1) {
    size -= messages.shift().content.length + 60;
    dropped++;
  }
  return { source: s.source, title: s.title, project: s.project, startedAt: s.startedAt, updatedAt: s.updatedAt, device: s.device, messageCount: s.messageCount, truncated: dropped, messages };
}

function checkPassword(pw) {
  const s = String(pw || '');
  if (s.length < 10) throw new Error('비밀번호는 10자 이상이어야 해요 (문장처럼 길게 쓰면 더 안전해요)');
  if (/^(.)\1+$/.test(s) || /^(0123456789|1234567890|password|qwerty)/i.test(s)) throw new Error('너무 쉬운 비밀번호예요');
}
