// Phone connection for the Mac app.
//
// The app server always needs an access token (the Mac window gets it as a cookie).
// When "휴대폰 연결" is on, the server also listens on the network, and a phone can
// trade a short pairing code shown on the Mac for that token:
//   GET  /pair        → { app: 'llm-control-center', name }      (only while pairing is on)
//   POST /pair {code} → { token }                                 (code: 6 digits, 10 min)
// Five wrong codes in a row throw the code away and lock pairing for 30 seconds.
import crypto from 'node:crypto';
import os from 'node:os';

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 30 * 1000;

export function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

export function createPairing({ getToken, name = os.hostname(), now = () => Date.now() } = {}) {
  let enabled = false;
  let code = null;
  let expires = 0;
  let fails = 0;
  let lockedUntil = 0;

  const rotate = () => {
    code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    expires = now() + CODE_TTL_MS;
    fails = 0;
  };

  // Current code for the Mac screen (a fresh one once the old one expired).
  const current = () => {
    if (!enabled) return null;
    if (!code || now() > expires) rotate();
    return { code, expiresAt: expires, locked: now() < lockedUntil };
  };

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  function readBody(req) {
    return new Promise((resolve) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 1024) req.destroy();
        else chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch {
          resolve({});
        }
      });
      req.on('error', () => resolve({}));
    });
  }

  return {
    get enabled() {
      return enabled;
    },
    setEnabled(on) {
      enabled = !!on;
      if (enabled) rotate();
      else code = null;
    },
    current,
    // Returns true when it answered the request itself.
    handle(req, res) {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/pair') return false;
      if (!enabled) {
        send(res, 404, { error: 'not found' });
        return true;
      }
      if (req.method === 'GET') {
        send(res, 200, { app: 'llm-control-center', name });
        return true;
      }
      if (req.method !== 'POST') {
        send(res, 405, { error: 'method not allowed' });
        return true;
      }
      readBody(req).then((body) => {
        if (now() < lockedUntil) return send(res, 429, { error: '잠시 후에 다시 시도해 주세요' });
        const cur = current();
        const given = String(body.code || '').replace(/\D/g, '');
        const ok = given.length === 6 && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(cur.code));
        if (!ok) {
          fails += 1;
          if (fails >= MAX_FAILS) {
            lockedUntil = now() + LOCK_MS;
            rotate();
          }
          return send(res, 403, { error: '코드가 맞지 않아요' });
        }
        rotate(); // one code, one phone
        send(res, 200, { token: getToken(), name });
      });
      return true;
    },
  };
}

// Addresses a phone could use to reach this Mac. Tailscale (100.64.0.0/10) is
// labelled so people know it also works away from home Wi-Fi.
export function lanAddresses(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list || []) {
      if (a.internal || a.family !== 'IPv4') continue;
      const [x, y] = a.address.split('.').map(Number);
      const tailscale = x === 100 && y >= 64 && y <= 127;
      if (x === 169 && y === 254) continue; // link-local
      out.push({ address: a.address, iface: name, kind: tailscale ? 'tailscale' : 'lan' });
    }
  }
  return out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'lan' ? -1 : 1));
}
