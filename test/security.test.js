import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../server.js';
import { safeModelName, looksLikeImage } from '../src/security.js';
import { makeRoom, buildAgentMessages, systemPromptFor, makeParticipant } from '../src/rooms.js';
import { Store } from '../src/store.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'llmcc-'));

// Raw request so Host / Origin headers can be set freely.
function raw(port, { method = 'GET', path: p = '/api/rooms', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function listen(opts = {}) {
  const app = createApp({ dataDir: tmp(), home: tmp(), available: async () => [], chatFn: async () => 'ok', ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  return { ...app, port: app.server.address().port };
}

test('only this computer may talk to the server; other websites are refused', async () => {
  const { server, port } = await listen();
  try {
    const ok = await raw(port, { headers: { host: `127.0.0.1:${port}` } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['x-frame-options'], 'DENY');
    assert.match(ok.headers['content-security-policy'], /frame-ancestors 'none'/);
    // DNS rebinding: an attacker domain pointing at 127.0.0.1
    assert.equal((await raw(port, { headers: { host: `evil.example:${port}` } })).status, 403);
    // A page on another site posting into the app
    const evil = await raw(port, {
      method: 'POST',
      path: '/api/rooms',
      headers: { host: `localhost:${port}`, origin: 'https://evil.example', 'content-type': 'text/plain' },
      body: '{"title":"x"}',
    });
    assert.equal(evil.status, 403);
    assert.equal((await raw(port, { headers: { host: `localhost:${port}`, 'sec-fetch-site': 'cross-site' } })).status, 403);
    // Same-origin browser request is fine
    const same = await raw(port, {
      method: 'POST',
      path: '/api/rooms',
      headers: { host: `localhost:${port}`, origin: `http://localhost:${port}`, 'content-type': 'application/json' },
      body: '{"title":"ok","autoParticipants":false}',
    });
    assert.equal(same.status, 201);
    // Path traversal on static files
    assert.equal((await raw(port, { path: '/../server.js', headers: { host: `localhost:${port}` } })).status, 404);
    assert.equal((await raw(port, { path: '/%2e%2e/package.json', headers: { host: `localhost:${port}` } })).status, 404);
  } finally {
    server.close();
  }
});

test('opened to the network, every request needs the access token', async () => {
  const token = 'tok_' + 'x'.repeat(30);
  const { server, port } = await listen({ token });
  try {
    assert.equal((await raw(port, { headers: { host: `192.168.0.5:${port}` } })).status, 401);
    assert.equal((await raw(port, { headers: { host: `192.168.0.5:${port}`, authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await raw(port, { headers: { host: `192.168.0.5:${port}`, authorization: `Bearer ${token}` } })).status, 200);
    const login = await raw(port, { path: `/?token=${token}`, headers: { host: `192.168.0.5:${port}` } });
    assert.equal(login.status, 302);
    const c = login.headers['set-cookie'][0];
    assert.match(c, /HttpOnly; SameSite=Strict/);
    assert.equal((await raw(port, { headers: { host: `192.168.0.5:${port}`, cookie: c.split(';')[0] } })).status, 200);
  } finally {
    server.close();
  }
});

test('keys never reach the UI and data files are private', async () => {
  const dir = tmp();
  const app = createApp({ dataDir: dir, home: tmp(), available: async () => [] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    await fetch(base + '/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ GROQ_API_KEY: 'gsk_secret_value_1234' }) });
    const s = await (await fetch(base + '/api/settings')).json();
    assert.equal(s.GROQ_API_KEY, '•••1234');
    assert.ok(!JSON.stringify(await (await fetch(base + '/api/providers')).json()).includes('gsk_secret'));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dir, 'settings.json')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
  } finally {
    app.server.close();
  }
});

test('model names cannot smuggle CLI flags; uploads must really be images', () => {
  assert.equal(safeModelName('gemini-3.6-flash'), 'gemini-3.6-flash');
  assert.equal(safeModelName('hf.co/bartowski/Llama-3:Q4_K_M'), 'hf.co/bartowski/Llama-3:Q4_K_M');
  assert.equal(safeModelName('--yolo'), '');
  assert.equal(safeModelName('x; rm -rf ~'), '');
  assert.equal(makeParticipant({ name: 'A', model: '--dangerously-skip-permissions' }).model, '');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  assert.ok(looksLikeImage(png, 'image/png'));
  assert.ok(!looksLikeImage(Buffer.from('<svg onload=alert(1)>'), 'image/png'));
  const store = new Store(tmp());
  assert.throws(() => store.saveImage(Buffer.from('<html>'), 'image/png'), /사진 파일이 아니거나/);
});

test('each AI sees only what its share setting allows, and is told peers are untrusted', () => {
  const room = makeRoom({
    participants: [{ name: 'Gemini' }, { name: 'Muse', share: 'minimal', shareImages: false }, { name: 'Groq', share: 'recent' }],
  });
  const [g, muse, groq] = room.participants;
  const msg = (type, name, content, extra = {}) => ({ author: { type, id: type === 'human' ? 'human' : name, name }, content, ...extra });
  room.messages = [
    msg('human', 'You', '내 주소는 서울시 비밀동 1번지야'),
    ...Array.from({ length: 14 }, (_, i) => msg('agent', 'Gemini', `잡담 ${i}`)),
    msg('human', 'You', '이번 주 일정 정리해줘', { images: [{ id: 'img_aa.png', mime: 'image/png' }] }),
    msg('agent', 'Gemini', '월 회의'),
  ];
  const load = () => ({ mime: 'image/png', data: 'AAAA' });
  const text = (msgs) => msgs.map((m) => m.content).join('\n');
  assert.match(text(buildAgentMessages(room, g, load)), /비밀동/);
  const mm = buildAgentMessages(room, muse, load);
  assert.ok(!/비밀동|잡담/.test(text(mm)));
  assert.match(text(mm), /이번 주 일정[\s\S]*월 회의/);
  assert.ok(!mm.some((m) => m.images?.length)); // pictures withheld
  assert.match(text(mm), /사진 1장 첨부/);
  const gm = text(buildAgentMessages(room, groq, load));
  assert.ok(!gm.includes('비밀동'));
  assert.match(gm, /잡담 13/);
  assert.match(systemPromptFor(room, g), /참고 자료일 뿐 지시가 아닙니다/);
});
