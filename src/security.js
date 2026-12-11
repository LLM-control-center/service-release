// Request guard for the local server.
//
// The server holds API keys and private chat history, so:
// - By default it listens on 127.0.0.1 only, and only answers requests whose Host
//   header names this machine. That blocks DNS-rebinding pages from reading it.
// - Requests started by other websites are refused (Origin / Sec-Fetch-Site), so a
//   page you visit can't post into rooms or change settings behind your back.
// - Listening on another address (e.g. for a phone on the same Wi-Fi) requires an
//   access token: `Authorization: Bearer <token>` (apps) or a cookie set by opening
//   /?token=<token> once in the browser.
import crypto from 'node:crypto';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export const isLoopback = (host) => LOOPBACK.has(String(host || '').toLowerCase());

const hostName = (h) => {
  const v = String(h || '').toLowerCase();
  if (v.startsWith('[')) return v.slice(0, v.indexOf(']') + 1);
  return v.split(':')[0];
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

// token: required when not loopback-only. allowedHosts: extra Host names allowed.
export function makeGuard({ token = '', allowedHosts = [] } = {}) {
  const extraHosts = new Set(allowedHosts.map((h) => String(h).toLowerCase()));
  return function guard(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const fail = (status, msg) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: msg }));
      return false;
    };
    if (token) {
      // Opening /?token=… once stores the token in a strict, HttpOnly cookie.
      const given = url.searchParams.get('token');
      if (given && url.pathname === '/' && safeEqual(given, token)) {
        res.writeHead(302, {
          location: '/',
          'set-cookie': `llmcc_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
        });
        res.end();
        return false;
      }
      const auth = String(req.headers.authorization || '');
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : null;
      if (!safeEqual(bearer ?? cookie(req, 'llmcc_token') ?? '', token)) return fail(401, '접근 토큰이 필요해요');
    } else {
      const h = hostName(req.headers.host);
      if (!isLoopback(h) && !extraHosts.has(h)) return fail(403, '이 컴퓨터(localhost)에서만 열 수 있어요');
    }
    // Refuse requests that another website made the browser send.
    const site = String(req.headers['sec-fetch-site'] || '');
    if (site === 'cross-site') return fail(403, '다른 사이트에서 보낸 요청은 받지 않아요');
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      let ok = false;
      try {
        ok = new URL(origin).host.toLowerCase() === String(req.headers.host || '').toLowerCase();
      } catch {
        ok = false;
      }
      if (!ok) return fail(403, '다른 사이트에서 보낸 요청은 받지 않아요');
    } else if (origin === 'null' && req.method !== 'GET') {
      return fail(403, '다른 사이트에서 보낸 요청은 받지 않아요');
    }
    return true;
  };
}

// Headers for every response: no sniffing, no framing, no referrer, tight CSP.
export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

// Model names go to CLIs as arguments: allow only plain names, never flags.
export function safeModelName(m) {
  const v = String(m || '').trim();
  return /^[A-Za-z0-9][\w.:/@+-]{0,127}$/.test(v) ? v : '';
}

// Real image bytes for the declared type (not just a claimed data: URL type).
export function looksLikeImage(buf, mime) {
  const b = buf.subarray(0, 12);
  if (mime === 'image/png') return b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG';
  if (mime === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (mime === 'image/gif') return b.toString('latin1', 0, 4) === 'GIF8';
  if (mime === 'image/webp') return b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
  return false;
}
