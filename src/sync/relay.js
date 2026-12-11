// Sync relay: stores and forwards encrypted change batches between one
// account's devices. It never sees passwords, keys or content. Zero deps,
// JSON/JSONL files on disk, so it runs on a Mac, a home server or any free
// Node host. Protocol: docs/sync-protocol.md
//
// Hardening:
//  - only sha256(authKey) and hashed device tokens are stored
//  - login throttling per account and per IP, bounded memory
//  - sign-up: the first account is free; after that an invite code (RELAY_INVITE) is required
//  - storage quota per account, cap on open long-polls, request size limit
//  - optional built-in HTTPS (RELAY_TLS_CERT / RELAY_TLS_KEY)
//  - password change rotates the account key, clears the old encrypted log and logs out every other device
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_BODY = 16 * 1024 * 1024;
const PAGE = 200;
const MAX_WAITERS = 16;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('base64url');
const rid = (p) => p + crypto.randomBytes(9).toString('base64url');
const normName = (u) => String(u || '').trim().toLowerCase();
const NAME_RE = /^[a-z0-9._@+-]{3,64}$/;
const B64_RE = /^[\w-]{16,512}$/;
const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Fixed-window counters with bounded memory (oldest entries are dropped).
class Limiter {
  constructor({ max, windowMs, size = 10000 }) {
    Object.assign(this, { max, windowMs, size, m: new Map() });
  }
  blocked(key) {
    const e = this.m.get(key);
    return !!e && e.until > Date.now();
  }
  hit(key) {
    const now = Date.now();
    let e = this.m.get(key);
    if (!e || e.reset < now) e = { n: 0, reset: now + this.windowMs, until: 0 };
    e.n++;
    // Past the limit: locked out, doubling each further failure (capped at 1h).
    if (e.n >= this.max) e.until = now + Math.min(this.windowMs * 2 ** (e.n - this.max), 3600000);
    this.m.delete(key);
    this.m.set(key, e);
    if (this.m.size > this.size) this.m.delete(this.m.keys().next().value);
  }
  clear(key) {
    this.m.delete(key);
  }
}

export function createRelay({
  dir,
  invite = process.env.RELAY_INVITE || '',
  maxAccountBytes = Number(process.env.RELAY_MAX_MB || 2048) * 1024 * 1024,
  tls = process.env.RELAY_TLS_CERT && process.env.RELAY_TLS_KEY ? { cert: fs.readFileSync(process.env.RELAY_TLS_CERT), key: fs.readFileSync(process.env.RELAY_TLS_KEY) } : null,
  trustProxy = process.env.RELAY_TRUST_PROXY === '1',
  minIter = 100000, // refuse key derivation too cheap to slow down password guessing
} = {}) {
  const MIN_ITER = minIter;
  fs.mkdirSync(path.join(dir, 'ops'), { recursive: true, mode: 0o700 });
  const file = (f) => path.join(dir, f);
  const readJson = (f, fb) => {
    try {
      return JSON.parse(fs.readFileSync(file(f), 'utf8'));
    } catch {
      return fb;
    }
  };
  const writeJson = (f, data) => {
    fs.writeFileSync(file(f) + '.tmp', JSON.stringify(data, null, 1), { mode: 0o600 });
    fs.renameSync(file(f) + '.tmp', file(f));
  };
  let secret = readJson('secret.json', null);
  if (!secret) writeJson('secret.json', (secret = { key: crypto.randomBytes(32).toString('base64url') }));
  const accounts = readJson('accounts.json', {}); // username -> account
  const tokens = readJson('tokens.json', {}); // sha(token) -> { accountId, deviceId }
  const byId = (id) => Object.values(accounts).find((a) => a.id === id);

  // Per-account op log, loaded lazily: { ops: [...], ids: Map, bytes }
  const logs = new Map();
  const logFile = (accountId) => file(path.join('ops', accountId + '.jsonl'));
  const log = (accountId) => {
    if (!logs.has(accountId)) {
      const f = logFile(accountId);
      const ops = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
      logs.set(accountId, { ops, ids: new Map(ops.map((o) => [o.id, o.seq])), bytes: ops.reduce((n, o) => n + o.b.length, 0) });
    }
    return logs.get(accountId);
  };
  const waiters = new Map(); // accountId -> Set<fn> (long-poll)
  const failByName = new Limiter({ max: 5, windowMs: 60000 });
  const failByIp = new Limiter({ max: 20, windowMs: 15 * 60000 });
  const signupByIp = new Limiter({ max: 5, windowMs: 60 * 60000 });

  const ipOf = (req) => (trustProxy && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
  const send = (res, status, body) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      // Bearer tokens only (no cookies), so cross-origin clients are safe to allow.
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
      ...(tls ? { 'strict-transport-security': 'max-age=31536000' } : {}),
    });
    res.end(status === 204 ? undefined : JSON.stringify(body));
  };
  const body = (req) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let n = 0;
      req.on('data', (c) => {
        n += c.length;
        if (n > MAX_BODY) {
          reject(Object.assign(new Error('요청이 너무 커요'), { status: 413 }));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolve(n ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
        } catch {
          reject(Object.assign(new Error('JSON 형식이 아니에요'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  const auth = (req) => {
    const t = /^Bearer ([\w-]{20,100})$/.exec(req.headers.authorization || '');
    const s = t && tokens[sha(t[1])];
    if (!s) return null;
    const acc = byId(s.accountId);
    const dev = acc?.devices.find((d) => d.id === s.deviceId && !d.revoked);
    return dev ? { acc, dev } : null;
  };
  const dropTokens = (pred) => {
    for (const [k, v] of Object.entries(tokens)) if (pred(v)) delete tokens[k];
    writeJson('tokens.json', tokens);
  };
  const newDevice = (acc, name) => {
    const dev = { id: rid('d_'), name: String(name || '기기').replace(/[\u0000-\u001f]/g, '').slice(0, 60), createdAt: new Date().toISOString() };
    acc.devices.push(dev);
    // Forget long-revoked devices so the list doesn't grow forever.
    acc.devices = acc.devices.filter((d) => !d.revoked || Date.now() - Date.parse(d.revoked) < 90 * 864e5);
    const token = crypto.randomBytes(32).toString('base64url');
    tokens[sha(token)] = { accountId: acc.id, deviceId: dev.id };
    writeJson('tokens.json', tokens);
    return { dev, token };
  };
  const session = (acc, dev, token) => ({ token, accountId: acc.id, deviceId: dev.id, wrappedKey: acc.wrappedKey, kdf: acc.kdf, salt: acc.salt, keyEpoch: acc.keyEpoch || 1 });
  const validKdf = (k) => k && k.alg === 'pbkdf2-sha256' && Number.isInteger(k.iter) && k.iter >= MIN_ITER && k.iter <= 10000000;
  const wake = (accountId) => {
    for (const fn of waiters.get(accountId) || []) fn();
  };

  async function route(req, res) {
    const url = new URL(req.url, 'http://relay');
    const p = url.pathname;
    const ip = ipOf(req);
    let g;
    if (req.method === 'OPTIONS') return send(res, 204);
    if (p === '/v1/health') return send(res, 200, { ok: true, service: 'llmcc-relay', version: 1, tls: !!tls });

    // Salt lookup before login. Unknown names get a stable fake salt so the
    // endpoint doesn't reveal which accounts exist.
    if ((g = /^\/v1\/accounts\/([^/]+)\/salt$/.exec(p)) && req.method === 'GET') {
      const name = normName(decodeURIComponent(g[1]));
      const acc = accounts[name];
      if (acc) return send(res, 200, { salt: acc.salt, kdf: acc.kdf });
      const fake = crypto.createHmac('sha256', secret.key).update(name).digest().subarray(0, 16).toString('base64url');
      return send(res, 200, { salt: fake, kdf: { alg: 'pbkdf2-sha256', iter: 600000 } });
    }
    if (p === '/v1/accounts' && req.method === 'POST') {
      if (signupByIp.blocked(ip)) return send(res, 429, { error: '잠시 후 다시 시도하세요' });
      const b = await body(req);
      signupByIp.hit(ip);
      // Personal relay: the first account is open; more accounts need the invite code.
      if (Object.keys(accounts).length && !(invite && safeEq(b.invite || '', invite))) {
        return send(res, 403, { error: '이 중계 서버는 새 계정을 받지 않아요. 서버 주인에게 초대 코드(RELAY_INVITE)를 받으세요' });
      }
      const name = normName(b.username);
      if (!NAME_RE.test(name)) return send(res, 400, { error: '아이디는 영문 소문자·숫자·._@+- 3~64자예요' });
      if (accounts[name]) return send(res, 409, { error: '이미 있는 아이디예요' });
      if (!B64_RE.test(b.authKey || '') || !B64_RE.test(b.salt || '') || !B64_RE.test(b.wrappedKey || '')) return send(res, 400, { error: 'authKey, salt, wrappedKey 형식이 맞지 않아요' });
      if (!validKdf(b.kdf)) return send(res, 400, { error: `키 유도 반복 횟수는 ${MIN_ITER} 이상이어야 해요` });
      const acc = { id: rid('a_'), username: name, salt: b.salt, kdf: { alg: b.kdf.alg, iter: b.kdf.iter }, verifier: sha(b.authKey), wrappedKey: b.wrappedKey, keyEpoch: 1, devices: [], createdAt: new Date().toISOString() };
      accounts[name] = acc;
      const { dev, token } = newDevice(acc, b.deviceName);
      writeJson('accounts.json', accounts);
      return send(res, 201, session(acc, dev, token));
    }
    if (p === '/v1/sessions' && req.method === 'POST') {
      const b = await body(req);
      const name = normName(b.username);
      if (failByIp.blocked(ip) || failByName.blocked(name)) return send(res, 429, { error: '로그인 시도가 너무 많아요. 잠시 후 다시 시도하세요' });
      const acc = accounts[name];
      if (!acc || !safeEq(sha(b.authKey || ''), acc.verifier)) {
        failByIp.hit(ip);
        failByName.hit(name);
        return send(res, 401, { error: '아이디나 비밀번호가 맞지 않아요' });
      }
      failByName.clear(name);
      const { dev, token } = newDevice(acc, b.deviceName);
      writeJson('accounts.json', accounts);
      return send(res, 201, session(acc, dev, token));
    }

    const me = auth(req);
    if (!me) return send(res, 401, { error: '다시 로그인해 주세요' });
    const { acc, dev } = me;

    if (p === '/v1/sessions/current' && req.method === 'DELETE') {
      dev.revoked = new Date().toISOString();
      dropTokens((v) => v.deviceId === dev.id);
      writeJson('accounts.json', accounts);
      return send(res, 200, { ok: true });
    }
    if (p === '/v1/devices' && req.method === 'GET') {
      return send(res, 200, { devices: acc.devices.filter((d) => !d.revoked).map((d) => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, current: d.id === dev.id })) });
    }
    if ((g = /^\/v1\/devices\/([\w-]+)$/.exec(p)) && req.method === 'DELETE') {
      const d = acc.devices.find((x) => x.id === g[1] && !x.revoked);
      if (!d) return send(res, 404, { error: '없는 기기예요' });
      d.revoked = new Date().toISOString();
      dropTokens((v) => v.deviceId === d.id);
      writeJson('accounts.json', accounts);
      return send(res, 200, { ok: true });
    }
    // Password change = key rotation. Needs the old authKey (a stolen device
    // token alone can't do it). The encrypted log under the old key is cleared
    // and every other device is logged out; this device re-uploads everything
    // under the new key, and the others merge back in when they log in again.
    if (p === '/v1/account/password' && req.method === 'POST') {
      const b = await body(req);
      if (failByIp.blocked(ip) || failByName.blocked(acc.username)) return send(res, 429, { error: '시도가 너무 많아요. 잠시 후 다시 시도하세요' });
      if (!safeEq(sha(b.authKey || ''), acc.verifier)) {
        failByIp.hit(ip);
        failByName.hit(acc.username);
        return send(res, 401, { error: '지금 비밀번호가 맞지 않아요' });
      }
      if (!B64_RE.test(b.newAuthKey || '') || !B64_RE.test(b.newSalt || '') || !B64_RE.test(b.newWrappedKey || '')) return send(res, 400, { error: '새 키 형식이 맞지 않아요' });
      if (!validKdf(b.newKdf)) return send(res, 400, { error: `키 유도 반복 횟수는 ${MIN_ITER} 이상이어야 해요` });
      Object.assign(acc, { salt: b.newSalt, kdf: { alg: b.newKdf.alg, iter: b.newKdf.iter }, verifier: sha(b.newAuthKey), wrappedKey: b.newWrappedKey, keyEpoch: (acc.keyEpoch || 1) + 1 });
      const now = new Date().toISOString();
      for (const d of acc.devices) if (d.id !== dev.id && !d.revoked) d.revoked = now;
      dropTokens((v) => v.accountId === acc.id && v.deviceId !== dev.id);
      writeJson('accounts.json', accounts);
      // Sequence numbers keep counting up so devices' cursors stay meaningful.
      const L = log(acc.id);
      const lastSeq = L.ops.at(-1)?.seq || 0;
      fs.writeFileSync(logFile(acc.id), '', { mode: 0o600 });
      logs.set(acc.id, { ops: [], ids: new Map(), bytes: 0, base: lastSeq });
      wake(acc.id);
      return send(res, 200, { ok: true, keyEpoch: acc.keyEpoch, cursor: lastSeq });
    }
    if (p === '/v1/ops' && req.method === 'POST') {
      const b = await body(req);
      const list = Array.isArray(b.ops) ? b.ops : [];
      if (Number(b.keyEpoch || 1) !== (acc.keyEpoch || 1)) return send(res, 409, { error: '계정 키가 바뀌었어요. 다시 로그인해 주세요', code: 'key-rotated' });
      const L = log(acc.id);
      const out = [];
      let lines = '';
      for (const o of list) {
        const id = String(o.id || '');
        if (!/^[\w-]{8,80}$/.test(id) || typeof o.blob !== 'string' || !/^[\w-]+$/.test(o.blob)) return send(res, 400, { error: 'op마다 id와 blob이 필요해요' });
        if (L.ids.has(id)) {
          out.push({ id, seq: L.ids.get(id) }); // retry of an op we already have
          continue;
        }
        if (L.bytes + o.blob.length > maxAccountBytes) return send(res, 507, { error: '이 계정의 중계 서버 저장 공간이 가득 찼어요' });
        const op = { seq: (L.ops.at(-1)?.seq || L.base || 0) + 1, id, d: dev.id, b: o.blob, at: new Date().toISOString() };
        L.ops.push(op);
        L.ids.set(id, op.seq);
        L.bytes += o.blob.length;
        lines += JSON.stringify(op) + '\n';
        out.push({ id, seq: op.seq });
      }
      if (lines) fs.appendFileSync(logFile(acc.id), lines, { mode: 0o600 });
      dev.lastSeenAt = new Date().toISOString();
      wake(acc.id);
      return send(res, 200, { ops: out, last: L.ops.at(-1)?.seq || L.base || 0 });
    }
    if (p === '/v1/ops' && req.method === 'GET') {
      const after = Math.max(0, Number(url.searchParams.get('after')) || 0);
      const wait = Math.min(30, Math.max(0, Number(url.searchParams.get('wait')) || 0));
      dev.lastSeenAt = new Date().toISOString();
      const page = () => {
        const cur = log(acc.id);
        const start = cur.ops.findIndex((o) => o.seq > after);
        const ops = start < 0 ? [] : cur.ops.slice(start, start + PAGE);
        return {
          ops: ops.map((o) => ({ seq: o.seq, id: o.id, deviceId: o.d, blob: o.b, at: o.at })),
          last: cur.ops.at(-1)?.seq || cur.base || 0,
          more: start >= 0 && start + PAGE < cur.ops.length,
          keyEpoch: acc.keyEpoch || 1,
        };
      };
      const first = page();
      if (first.ops.length || !wait) return send(res, 200, first);
      // Long-poll: answer as soon as another device pushes, or after `wait` seconds.
      if (!waiters.has(acc.id)) waiters.set(acc.id, new Set());
      const set = waiters.get(acc.id);
      if (set.size >= MAX_WAITERS) return send(res, 200, first);
      const done = () => {
        clearTimeout(t);
        set.delete(done);
        if (!res.writableEnded) send(res, auth(req) ? 200 : 401, auth(req) ? page() : { error: '다시 로그인해 주세요' });
      };
      const t = setTimeout(done, wait * 1000);
      set.add(done);
      req.on('close', () => {
        clearTimeout(t);
        set.delete(done);
      });
      return;
    }
    send(res, 404, { error: 'not found' });
  }

  const handler = (req, res) =>
    route(req, res).catch((err) => {
      if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : '서버 오류' });
      else res.end();
    });
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.requestTimeout = 60000;
  server.headersTimeout = 20000;
  return { server };
}
