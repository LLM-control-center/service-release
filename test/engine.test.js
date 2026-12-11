import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { RoomRunner, makeRoom, isTransient } from '../src/rooms.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'llmcc-'));
const who = (req) => req.system.match(/이름은 "(.+?)"/)?.[1];
const fast = { turnTimeoutMs: 60, retries: 2, retryBaseMs: 5, maxCallsPerRun: 60 };
const room2 = (store, extra = {}) =>
  store.saveRoom(makeRoom({ mode: 'all', autoParticipants: false, numberCheck: false, coverageCheck: false, participants: [{ name: 'A' }, { name: 'B' }], ...extra }));
const agentMsgs = (store, id) => store.getRoom(id).messages.filter((m) => m.author.type === 'agent');

test('transient failures are retried; a stuck AI times out without blocking the others', async () => {
  assert.ok(isTransient(new Error('429 Too Many Requests')));
  assert.ok(isTransient(new Error('fetch failed')));
  assert.ok(!isTransient(new Error('401 Unauthorized: bad key')));
  const store = new Store(tmp());
  const tries = { A: 0, B: 0 };
  const runner = new RoomRunner(store, {
    limits: fast,
    chatFn: async (_p, req) => {
      const n = who(req);
      tries[n]++;
      if (n === 'A' && tries.A === 1) throw new Error('503 overloaded');
      if (n === 'B') return new Promise(() => {}); // never answers
      return 'A ok';
    },
  });
  const retries = [];
  runner.on('event', (e) => e.type === 'retry' && retries.push(e.data));
  const room = room2(store);
  await (await runner.handleHuman(room.id, 'hi')).run;
  const msgs = agentMsgs(store, room.id);
  assert.equal(msgs[0].content, 'A ok');
  assert.match(msgs[1].content, /오류: 응답 시간 초과/);
  assert.equal(tries.A, 2);
  assert.equal(tries.B, 3); // first try + 2 retries, each timed out
  assert.equal(retries[0].provider, 'mock');
});

test('a permanent error is not retried and the room keeps going', async () => {
  const store = new Store(tmp());
  let calls = 0;
  const runner = new RoomRunner(store, {
    limits: fast,
    chatFn: async (_p, req) => {
      calls++;
      if (who(req) === 'A') throw new Error('401 invalid api key');
      return 'B ok';
    },
  });
  const room = room2(store);
  await (await runner.handleHuman(room.id, 'hi')).run;
  assert.equal(calls, 2);
  assert.deepEqual(agentMsgs(store, room.id).map((m) => m.content), ['오류: 401 invalid api key', 'B ok']);
});

test('stop cancels the call in flight right away', async () => {
  const store = new Store(tmp());
  let signal;
  const runner = new RoomRunner(store, {
    limits: { ...fast, turnTimeoutMs: 60_000 },
    chatFn: (_p, req) => {
      signal = req.signal;
      return new Promise(() => {});
    },
  });
  const room = room2(store);
  const { run } = await runner.handleHuman(room.id, 'hi');
  await new Promise((r) => setTimeout(r, 20));
  const t = Date.now();
  assert.equal(runner.stop(room.id), true);
  await run;
  assert.ok(Date.now() - t < 500);
  assert.ok(signal.aborted);
  const msgs = store.getRoom(room.id).messages;
  assert.deepEqual(msgs.map((m) => m.author.type), ['human', 'system']);
  assert.equal(msgs[1].content, '멈췄어요.');
  assert.equal(runner.status(room.id).running, false);
  assert.equal(store.getRoom(room.id).run, undefined);
});

test('a run has a call budget, so endless discussions stop', async () => {
  const store = new Store(tmp());
  const runner = new RoomRunner(store, { limits: { ...fast, maxCallsPerRun: 3 }, chatFn: async () => 'ok' });
  const room = room2(store);
  await runner.autoRun(room.id, { rounds: 10 });
  const msgs = store.getRoom(room.id).messages;
  assert.equal(msgs.filter((m) => m.author.type === 'agent').length, 3);
  assert.match(msgs.at(-1).content, /AI 호출은 3번까지/);
});

test('a job cut off by a restart is marked and can be resumed where it stopped', async () => {
  const dir = tmp();
  const store = new Store(dir);
  const room = room2(store);
  // Simulate a crash in the middle of a 3-round discussion (1 round done).
  const r = store.getRoom(room.id);
  r.run = { mode: 'auto', params: { rounds: 3, done: 1 }, startedAt: new Date().toISOString() };
  store.saveRoom(r);

  const runner = new RoomRunner(new Store(dir), { limits: fast, chatFn: async (_p, req) => `${who(req)} 계속` });
  assert.deepEqual(runner.recover(), [room.id]);
  const after = runner.store.getRoom(room.id);
  assert.equal(after.run, undefined);
  assert.equal(after.interrupted.mode, 'auto');
  assert.match(after.messages.at(-1).content, /이어서 하기/);
  assert.deepEqual(runner.recover(), []); // only once

  await runner.resume(room.id);
  assert.equal(agentMsgs(runner.store, room.id).length, 4); // 2 rounds left × 2 AIs
  assert.equal(runner.store.getRoom(room.id).interrupted, undefined);
  assert.throws(() => runner.resume(room.id), /이어서 할 진행이 없어요/);

  // While running, the job is recorded in the room file.
  let seenRun;
  const r2 = new RoomRunner(runner.store, {
    limits: fast,
    chatFn: async () => {
      seenRun = runner.store.getRoom(room.id).run;
      return 'x';
    },
  });
  await r2.autoRun(room.id, { rounds: 1 });
  assert.equal(seenRun.mode, 'auto');
  assert.equal(seenRun.params.rounds, 1);
});

test('debate: positions, opening + rebuttal rounds, neutral judge verdict, resumable', async () => {
  const store = new Store(tmp());
  const log = [];
  const runner = new RoomRunner(store, {
    limits: fast,
    chatFn: async (_p, req) => {
      if (req.system.includes('토론 진행자')) {
        log.push('positions');
        return '{"positions":["주 4일제 도입","현행 유지","부분 도입"]}';
      }
      const n = who(req);
      const task = req.system.includes('심판입니다') ? 'judge' : req.system.includes('라운드입니다') ? 'rebut' : 'open';
      log.push(`${n}:${task}`);
      if (task === 'rebut') assert.match(req.system, /인용한 뒤 직접 반박/);
      return task === 'judge' ? '판정: 부분 도입 쪽 근거가 탄탄' : `${n} 주장`;
    },
  });
  const room = store.saveRoom(
    makeRoom({ autoParticipants: false, numberCheck: false, coverageCheck: false, participants: [{ name: 'Gemini' }, { name: 'Codex' }, { name: 'Groq' }, { name: 'Claude' }] }),
  );
  assert.throws(() => runner.debate(room.id, { topic: '' }), /주제/);
  await runner.debate(room.id, { topic: '주 4일제를 도입해야 할까?', rounds: 2 });
  // 4 AIs → 3 debaters + the last as a separate judge.
  assert.deepEqual(log, [
    'positions',
    'Gemini:open', 'Codex:open', 'Groq:open',
    'Gemini:rebut', 'Codex:rebut', 'Groq:rebut',
    'Claude:judge',
  ]);
  const msgs = store.getRoom(room.id).messages;
  assert.equal(msgs[0].content, '토론 주제: 주 4일제를 도입해야 할까?');
  assert.equal(msgs[1].kind, 'debate-setup');
  assert.match(msgs[1].content, /• Gemini: 주 4일제 도입\n• Codex: 현행 유지\n• Groq: 부분 도입\n심판: Claude · 2라운드/);
  assert.deepEqual(msgs.filter((m) => m.kind === 'debate').map((m) => m.debate.round), [1, 1, 1, 2, 2, 2]);
  assert.equal(msgs.at(-1).kind, 'verdict');

  // Given sides, two AIs: the lead judges and is told to stay neutral.
  log.length = 0;
  const two = store.saveRoom(makeRoom({ autoParticipants: false, numberCheck: false, coverageCheck: false, participants: [{ name: 'A' }, { name: 'B' }] }));
  const sys = [];
  const r2 = new RoomRunner(store, { limits: fast, chatFn: async (_p, req) => (sys.push(req.system), 'ok') });
  await r2.debate(two.id, { topic: 't', rounds: 1, sides: '찬성, 반대' });
  assert.equal(sys.length, 3); // no positions call: 2 openings + verdict
  assert.match(sys[2], /자기 입장을 잊고 공정하게/);
  assert.match(store.getRoom(two.id).messages[1].content, /• A: 찬성\n• B: 반대/);

  // Cut off after round 1 of 3 → resume runs rounds 2–3 and the verdict, without a new setup.
  const r = store.getRoom(two.id);
  r.run = { mode: 'debate', params: { topic: 't', rounds: 3, done: 1, judgeId: r.participants[0].id, debaterIds: r.participants.map((p) => p.id), positions: { [r.participants[0].id]: '찬성', [r.participants[1].id]: '반대' } } };
  store.saveRoom(r);
  const r3 = new RoomRunner(store, { limits: fast, chatFn: async (_p, req) => (req.system.includes('심판입니다') ? '판정: x' : `${who(req)} r`) });
  r3.recover();
  const before = store.getRoom(two.id).messages.length;
  await r3.resume(two.id);
  const added = store.getRoom(two.id).messages.slice(before);
  assert.deepEqual(added.map((m) => m.kind), ['debate', 'debate', 'debate', 'debate', 'verdict']);
  assert.deepEqual(added.filter((m) => m.debate).map((m) => m.debate.round), [2, 2, 3, 3]);
});

test('several rooms run at the same time without affecting each other', async () => {
  const store = new Store(tmp());
  const runner = new RoomRunner(store, {
    limits: fast,
    chatFn: async (_p, req) => {
      await new Promise((r) => setTimeout(r, 10));
      if (req.system.includes('대화 주제: 고장')) throw new Error('401 bad key');
      return 'ok';
    },
  });
  const a = room2(store, { title: 'A' });
  const b = room2(store, { title: 'B' });
  const c = room2(store, { title: 'C', topic: '고장' });
  const ra = runner.autoRun(a.id, { rounds: 20 });
  const rb = runner.autoRun(b.id, { rounds: 3 });
  const rc = runner.autoRun(c.id, { rounds: 2 });
  await assert.rejects(runner.autoRun(a.id, { rounds: 1 }), /이미 진행 중/); // one job per room
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runner.stop(a.id), true);
  await Promise.all([ra, rb, rc]);
  const count = (id) => store.getRoom(id).messages.filter((m) => m.author.type === 'agent' && !m.error).length;
  assert.ok(count(a.id) < 40); // stopped early
  assert.equal(count(b.id), 6); // unaffected by A's stop and C's failures
  assert.equal(store.getRoom(c.id).messages.filter((m) => m.error).length, 4);
  assert.ok(!store.getRoom(b.id).messages.some((m) => m.content === '멈췄어요.'));
  assert.deepEqual([a, b, c].map((r) => runner.status(r.id).running), [false, false, false]);
});
