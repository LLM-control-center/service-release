import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPairing, lanAddresses } from '../phone.js';

async function withServer(pairing, fn) {
  const server = http.createServer((req, res) => {
    if (!pairing.handle(req, res)) res.writeHead(418).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.close();
  }
}
const post = (base, code) => fetch(`${base}/pair`, { method: 'POST', body: JSON.stringify({ code }) });

test('pairing is off until enabled, other paths pass through', async () => {
  const p = createPairing({ getToken: () => 'tok' });
  await withServer(p, async (base) => {
    assert.equal((await fetch(`${base}/pair`)).status, 404);
    assert.equal((await fetch(`${base}/api/rooms`)).status, 418);
  });
});

test('right code gives the token once, then the code changes', async () => {
  const p = createPairing({ getToken: () => 'tok', name: 'mac' });
  p.setEnabled(true);
  await withServer(p, async (base) => {
    assert.deepEqual(await (await fetch(`${base}/pair`)).json(), { app: 'llm-control-center', name: 'mac' });
    const { code } = p.current();
    const ok = await post(base, code.slice(0, 3) + ' ' + code.slice(3));
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).token, 'tok');
    assert.notEqual(p.current().code, code);
    assert.equal((await post(base, code)).status, 403);
  });
});

test('five wrong codes lock pairing and replace the code', async () => {
  let t = 0;
  const p = createPairing({ getToken: () => 'tok', now: () => t });
  p.setEnabled(true);
  const { code } = p.current();
  const wrong = code === '000000' ? '111111' : '000000';
  await withServer(p, async (base) => {
    for (let i = 0; i < 5; i++) assert.equal((await post(base, wrong)).status, 403);
    assert.notEqual(p.current().code, code);
    assert.equal((await post(base, p.current().code)).status, 429);
    t += 31_000;
    assert.equal((await post(base, p.current().code)).status, 200);
  });
});

test('codes expire', () => {
  let t = 0;
  const p = createPairing({ getToken: () => 'tok', now: () => t });
  p.setEnabled(true);
  const first = p.current().code;
  t += 11 * 60 * 1000;
  // A new random code may collide with the old one 1 in a million times; check expiry moved.
  assert.ok(p.current().expiresAt > 10 * 60 * 1000, first);
});

test('lanAddresses lists LAN first, marks Tailscale, skips loopback and link-local', () => {
  const list = lanAddresses({
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    utun4: [{ address: '100.88.1.2', family: 'IPv4', internal: false }],
    en0: [{ address: '192.168.0.12', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }],
    en5: [{ address: '169.254.3.3', family: 'IPv4', internal: false }],
  });
  assert.deepEqual(list.map((a) => [a.address, a.kind]), [['192.168.0.12', 'lan'], ['100.88.1.2', 'tailscale']]);
});
