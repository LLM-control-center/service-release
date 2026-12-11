import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';
import { createRelay } from '../src/sync/relay.js';
import { deriveKeys, encryptBatch, decryptBatch, newMasterKey, wrapKey, unwrapKey } from '../src/sync/crypto.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'llmcc-sync-'));
const KDF = { alg: 'pbkdf2-sha256', iter: 1000 }; // fast for tests; real default is 600k
const HOME = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'home');

async function listen(server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
}

async function device(name, { home } = {}) {
  const app = createApp({ available: async () => [], dataDir: tmp(), home: home || tmp(), syncLive: false, syncKdf: KDF, deviceName: name });
  const base = await listen(app.server);
  const j = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { ...app, j, close: () => app.server.close() };
}

test('crypto: key wrap and batch round-trip, wrong password and wrong account fail', () => {
  const { authKey, kek } = deriveKeys('correct horse', 'c2FsdHNhbHRzYWx0c2FsdA', KDF);
  assert.equal(deriveKeys('correct horse', 'c2FsdHNhbHRzYWx0c2FsdA', KDF).authKey, authKey);
  const mk = newMasterKey();
  const wrapped = wrapKey(kek, mk);
  assert.deepEqual(unwrapKey(kek, wrapped), mk);
  assert.throws(() => unwrapKey(deriveKeys('wrong', 'c2FsdHNhbHRzYWx0c2FsdA', KDF).kek, wrapped), /비밀번호/);
  const recs = [{ k: 'room/x/f/title', t: '1', v: 'x'.repeat(2000) }];
  const blob = encryptBatch(mk, 'a_1', recs);
  assert.deepEqual(decryptBatch(mk, 'a_1', blob), recs);
  assert.throws(() => decryptBatch(mk, 'a_2', blob));
});

test('two devices: sign up, log in, rooms merge both ways, deletes and concurrent edits', async () => {
  const relayDir = tmp();
  const relay = createRelay({ dir: relayDir, minIter: 1000 });
  const relayUrl = await listen(relay.server);
  const mac = await device('Mac', { home: HOME });
  const phone = await device('Phone');
  try {
    // Mac has local data before the account exists.
    const { body: room } = await mac.j('POST', '/api/rooms', { title: '여행 계획', participants: [{ name: 'A' }] });
    await mac.j('POST', `/api/rooms/${room.id}/messages`, { content: '부산 2박 일정 짜 줘', respond: 'none' });
    mac.store.saveSettings({ GEMINI_API_KEY: 'gm-secret-1234' });

    const short = await mac.j('POST', '/api/sync/signup', { server: relayUrl, username: 'alice', password: 'short' });
    assert.equal(short.status, 400);
    const up = await mac.j('POST', '/api/sync/signup', { server: relayUrl, username: 'Alice', password: 'correct horse battery' });
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.equal(up.body.username, 'alice');
    assert.equal(up.body.pending, 0);

    // Relay stores only ciphertext.
    const raw = fs.readdirSync(path.join(relayDir, 'ops')).map((f) => fs.readFileSync(path.join(relayDir, 'ops', f), 'utf8')).join('');
    assert.ok(raw.length > 0);
    assert.ok(!raw.includes('부산') && !raw.includes('여행') && !raw.includes('gm-secret'));
    assert.ok(!fs.readFileSync(path.join(relayDir, 'accounts.json'), 'utf8').includes('correct horse'));

    const bad = await phone.j('POST', '/api/sync/login', { server: relayUrl, username: 'alice', password: 'nope nope nope' });
    assert.equal(bad.status, 401);
    const inn = await phone.j('POST', '/api/sync/login', { server: relayUrl, username: 'alice', password: 'correct horse battery' });
    assert.equal(inn.status, 201, JSON.stringify(inn.body));

    let pr = (await phone.j('GET', `/api/rooms/${room.id}`)).body;
    assert.equal(pr.title, '여행 계획');
    assert.equal(pr.messages[0].content, '부산 2박 일정 짜 줘');
    // API keys don't sync unless opted in.
    assert.equal(phone.store.getSettings().GEMINI_API_KEY, undefined);

    // Phone writes while "offline" (no sync), Mac renames at the same time.
    const { body: pm } = await phone.j('POST', `/api/rooms/${room.id}/messages`, { content: '폰에서 추가', respond: 'none' });
    await mac.j('PATCH', `/api/rooms/${room.id}`, { title: '부산 여행' });
    await mac.j('POST', `/api/rooms/${room.id}/messages`, { content: '맥에서 추가', respond: 'none' });
    await phone.j('POST', '/api/sync/now');
    await mac.j('POST', '/api/sync/now');
    await phone.j('POST', '/api/sync/now');
    const a = mac.store.getRoom(room.id);
    const b = phone.store.getRoom(room.id);
    assert.equal(a.title, '부산 여행');
    assert.equal(b.title, '부산 여행');
    assert.deepEqual(a.messages.map((m) => m.content).sort(), ['맥에서 추가', '부산 2박 일정 짜 줘', '폰에서 추가'].sort());
    assert.deepEqual(a.messages.map((m) => m.id), b.messages.map((m) => m.id));
    assert.ok(b.messages.some((m) => m.id === pm.id));

    // Same field edited on both: the later edit wins on both devices.
    await mac.j('PATCH', `/api/rooms/${room.id}`, { topic: '맥 주제' });
    await new Promise((r) => setTimeout(r, 5));
    await phone.j('PATCH', `/api/rooms/${room.id}`, { topic: '폰 주제' });
    await mac.j('POST', '/api/sync/now');
    await phone.j('POST', '/api/sync/now');
    await mac.j('POST', '/api/sync/now');
    assert.equal(mac.store.getRoom(room.id).topic, '폰 주제');
    assert.equal(phone.store.getRoom(room.id).topic, '폰 주제');

    // Opt in to API key sync.
    await mac.j('PUT', '/api/sync/options', { secrets: true });
    await phone.j('PUT', '/api/sync/options', { secrets: true });
    await mac.j('POST', '/api/sync/now');
    await phone.j('POST', '/api/sync/now');
    assert.equal(phone.store.getSettings().GEMINI_API_KEY, 'gm-secret-1234');

    // CLI sessions on the Mac show up on the phone, marked with the device.
    const macSessions = (await mac.j('GET', '/api/sessions')).body;
    assert.ok(macSessions.length > 0);
    const ps = (await phone.j('GET', '/api/sessions')).body;
    assert.equal(ps.length, macSessions.length);
    assert.ok(ps.every((s) => s.id.startsWith('r_') && s.device === 'Mac'));
    const one = (await phone.j('GET', `/api/sessions/${ps[0].id}`)).body;
    assert.ok(one.messages.length > 0);
    const toRoom = await phone.j('POST', `/api/sessions/${ps[0].id}/to-room`, {});
    assert.equal(toRoom.status, 201);

    // Delete on phone → gone on Mac.
    await phone.j('DELETE', `/api/rooms/${room.id}`);
    await phone.j('POST', '/api/sync/now');
    await mac.j('POST', '/api/sync/now');
    assert.equal(mac.store.getRoom(room.id), null);

    // Devices list and logout (local data stays).
    const devs = (await mac.j('GET', '/api/sync/devices')).body.devices;
    assert.deepEqual(devs.map((d) => d.name).sort(), ['Mac', 'Phone']);
    await phone.j('POST', '/api/sync/logout');
    assert.equal((await phone.j('GET', '/api/sync')).body.signedIn, false);
    assert.ok(phone.store.listRooms().length > 0);
    assert.equal((await mac.j('GET', '/api/sync/devices')).body.devices.length, 1);
  } finally {
    mac.close();
    phone.close();
    relay.server.close();
  }
});

test('relay: unknown usernames get a stable fake salt, ops are idempotent, long-poll wakes on push', async () => {
  const relay = createRelay({ dir: tmp(), minIter: 1000 });
  const url = await listen(relay.server);
  const j = async (method, p, body, token) => {
    const res = await fetch(url + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    const s1 = (await j('GET', '/v1/accounts/ghost/salt')).body.salt;
    assert.equal((await j('GET', '/v1/accounts/ghost/salt')).body.salt, s1);
    const acc = (await j('POST', '/v1/accounts', { username: 'user1', authKey: 'k'.repeat(43), salt: 's'.repeat(22), kdf: KDF, wrappedKey: 'w'.repeat(80), deviceName: 'A' })).body;
    const b = (await j('POST', '/v1/sessions', { username: 'user1', authKey: 'k'.repeat(43), deviceName: 'B' })).body;
    assert.equal((await j('GET', '/v1/ops?after=0', null, 'bogus')).status, 401);
    const waiting = j('GET', '/v1/ops?after=0&wait=10', null, b.token);
    await new Promise((r) => setTimeout(r, 50));
    const op = { id: 'op_abcdefgh1', blob: 'xx' };
    await j('POST', '/v1/ops', { ops: [op] }, acc.token);
    const again = await j('POST', '/v1/ops', { ops: [op] }, acc.token);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.last, 1);
    const got = (await waiting).body;
    assert.equal(got.ops.length, 1);
    assert.equal(got.ops[0].deviceId, acc.deviceId);
  } finally {
    relay.server.close();
  }
});

test('security: local API rejects other websites and foreign hosts', async () => {
  const d = await device('Mac');
  try {
    const url = d.server.address().port;
    const post = (headers) => fetch(`http://127.0.0.1:${url}/api/sync/logout`, { method: 'POST', headers: { 'content-type': 'text/plain', ...headers }, body: '{}' });
    assert.equal((await post({ origin: 'https://evil.example' })).status, 403);
    assert.equal((await post({ origin: 'null' })).status, 403);
    assert.equal((await post({ 'sec-fetch-site': 'cross-site' })).status, 403);
    const http = await import('node:http');
    const status = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: url, path: '/api/rooms', headers: { host: 'attacker.example' } }, (res) => resolve(res.statusCode)));
    assert.equal(status, 403);
    assert.equal((await post({ origin: `http://127.0.0.1:${url}` })).status, 200);
  } finally {
    d.close();
  }
});

test('security: relay hardening and client checks', async () => {
  const relay = createRelay({ dir: tmp(), minIter: 1000, invite: 'let-me-in' });
  const relayUrl = await listen(relay.server);
  const a = await device('A');
  const b = await device('B');
  const c = await device('C');
  try {
    // Internet-facing http is refused; private / Tailscale addresses are fine.
    const { checkRelayUrl } = await import('../src/sync/engine.js');
    assert.throws(() => checkRelayUrl('http://relay.example.com'), /https/);
    assert.doesNotThrow(() => checkRelayUrl('https://relay.example.com'));
    for (const ok of ['http://127.0.0.1:4318', 'http://100.101.1.2:4318', 'http://mac.tail1234.ts.net:4318', 'http://192.168.0.5:4318', 'http://my-mac:4318']) assert.doesNotThrow(() => checkRelayUrl(ok), ok);

    const pw = 'correct horse battery';
    assert.equal((await a.j('POST', '/api/sync/signup', { server: relayUrl, username: 'alice', password: 'aaaaaaaaaaaa' })).status, 400);
    assert.equal((await a.j('POST', '/api/sync/signup', { server: relayUrl, username: 'alice', password: pw })).status, 201);
    // Second account needs the invite code.
    const noInvite = await c.j('POST', '/api/sync/signup', { server: relayUrl, username: 'mallory', password: pw });
    assert.equal(noInvite.status, 400);
    assert.match(noInvite.body.error, /초대 코드/);

    // A relay asking for a cheap key derivation is refused by the client.
    const evil = (await import('node:http')).createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ salt: 'c2FsdHNhbHRzYWx0c2FsdA', kdf: { alg: 'pbkdf2-sha256', iter: 1 } }));
    });
    const evilUrl = await listen(evil);
    const r = await c.j('POST', '/api/sync/login', { server: evilUrl, username: 'alice', password: pw });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /안전하지 않은/);
    evil.close();

    // Password guessing gets throttled.
    let last;
    for (let i = 0; i < 6; i++) last = await c.j('POST', '/api/sync/login', { server: relayUrl, username: 'someone', password: 'wrong password ' + i });
    assert.equal(last.status, 400);
    assert.match(last.body.error, /너무 많아요/);

    // B logs in, data flows.
    assert.equal((await b.j('POST', '/api/sync/login', { server: relayUrl, username: 'alice', password: pw })).status, 201);
    const { body: room } = await a.j('POST', '/api/rooms', { title: '비밀 방', participants: [{ name: 'A' }] });
    await a.j('POST', '/api/sync/now');
    await b.j('POST', '/api/sync/now');
    assert.equal(b.store.getRoom(room.id).title, '비밀 방');

    // Tampered or foreign blobs are ignored; records with far-future clocks too.
    const { encryptBatch } = await import('../src/sync/crypto.js');
    const acct = JSON.parse(fs.readFileSync(path.join(b.sync.dir, 'account.json'), 'utf8'));
    const mk = Buffer.from(acct.masterKey, 'base64url');
    const future = (Date.now() + 10 * 864e5).toString(36).padStart(9, '0') + '.0000.d_x';
    const good = encryptBatch(mk, acct.accountId, [{ k: `room/${room.id}/f/title`, t: future, v: '해킹' }, { k: `room/${room.id}/f/__proto__`, t: future, v: { polluted: 1 } }]);
    const tampered = good.slice(0, -6) + (good.at(-6) === 'A' ? 'B' : 'A') + good.slice(-5);
    const push = (blob) => fetch(new URL('v1/ops', acct.server), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${acct.token}` }, body: JSON.stringify({ keyEpoch: 1, ops: [{ id: 'op_' + Math.random().toString(36).slice(2, 12), blob }] }) });
    await push(tampered);
    await push(good);
    await a.j('POST', '/api/sync/now');
    assert.equal(a.store.getRoom(room.id).title, '비밀 방');
    assert.equal({}.polluted, undefined);

    // Password change: rotates the key, logs B out, A keeps working, B re-logs in and merges.
    await b.j('POST', `/api/rooms/${room.id}/messages`, { content: 'B 오프라인 메모', respond: 'none' });
    assert.equal((await a.j('POST', '/api/sync/password', { password: 'wrong wrong wrong', newPassword: 'new horse battery staple' })).status, 401);
    const ch = await a.j('POST', '/api/sync/password', { password: pw, newPassword: 'new horse battery staple' });
    assert.equal(ch.status, 200, JSON.stringify(ch.body));
    const bs = await b.j('POST', '/api/sync/now');
    assert.equal(bs.status, 401);
    assert.equal((await b.j('GET', '/api/sync/devices')).status, 400);
    await b.j('POST', '/api/sync/logout');
    assert.equal((await b.j('POST', '/api/sync/login', { server: relayUrl, username: 'alice', password: pw })).status, 401);
    assert.equal((await b.j('POST', '/api/sync/login', { server: relayUrl, username: 'alice', password: 'new horse battery staple' })).status, 201);
    await a.j('POST', '/api/sync/now');
    const msgs = a.store.getRoom(room.id).messages.map((m) => m.content);
    assert.ok(msgs.includes('B 오프라인 메모'), msgs.join());
    assert.equal(b.store.getRoom(room.id).title, '비밀 방');
  } finally {
    a.close();
    b.close();
    c.close();
    relay.server.close();
  }
});
