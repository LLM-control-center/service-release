import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { RoomRunner, makeRoom, buildAgentMessages, systemPromptFor } from '../src/rooms.js';
import { createApp } from '../server.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'llmcc-'));

test('each agent sees its own lines as assistant and others as tagged user turns', () => {
  const room = makeRoom({ participants: [{ name: 'A' }, { name: 'B' }] });
  const [a, b] = room.participants;
  room.messages = [
    { author: { type: 'human', id: 'human', name: 'You' }, content: 'hi' },
    { author: { type: 'agent', id: a.id, name: 'A' }, content: 'A says' },
    { author: { type: 'agent', id: b.id, name: 'B' }, content: 'B says' },
  ];
  assert.deepEqual(buildAgentMessages(room, a), [
    { role: 'user', content: '[You]: hi' },
    { role: 'assistant', content: 'A says' },
    { role: 'user', content: '[B]: B says' },
  ]);
  // B's view: consecutive user turns merge, and it ends on a user turn.
  const vb = buildAgentMessages(room, b);
  assert.equal(vb[0].content, '[You]: hi\n\n[A]: A says');
  assert.equal(vb.at(-1).role, 'user');
  assert.match(systemPromptFor(room, a), /당신의 이름은 "A"/);
});

test('autoRun: round-robin, stop works, errors become messages', async () => {
  const store = new Store(tmp());
  const calls = [];
  const runner = new RoomRunner(store, {
    chatFn: async (provider, req) => {
      calls.push(req.system.match(/"(.+?)"/)[1]);
      if (provider === 'broken') throw new Error('boom');
      return 'ok';
    },
  });
  const room = store.saveRoom(makeRoom({ participants: [{ name: 'A' }, { name: 'B' }, { name: 'C', provider: 'broken' }] }));
  await runner.autoRun(room.id, { rounds: 2, kickoff: '주제: 점심 메뉴' });
  assert.deepEqual(calls, ['A', 'B', 'C', 'A', 'B', 'C']);
  const msgs = store.getRoom(room.id).messages;
  assert.equal(msgs.length, 7);
  assert.equal(msgs.filter((m) => m.error).length, 2);

  // stop mid-run
  const slow = new RoomRunner(store, { chatFn: () => new Promise((r) => setTimeout(() => r('x'), 20)) });
  const p = slow.autoRun(room.id, { rounds: 10 });
  setTimeout(() => slow.stop(room.id), 30);
  await p;
  assert.ok(store.getRoom(room.id).messages.length < 7 + 30);
  assert.equal(slow.status(room.id).running, false);
});

test('HTTP: create room, @mention only wakes that agent, import session into room', async () => {
  const { server } = createApp({
    available: async () => [],
    dataDir: tmp(),
    home: path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'home'),
    chatFn: async (_p, req) => `reply from ${req.system.match(/"(.+?)"/)[1]}`,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const j = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    const { body: room } = await j('POST', '/api/rooms', { title: 't', participants: [{ name: 'Claude' }, { name: 'GPT' }] });
    await j('POST', `/api/rooms/${room.id}/messages`, { content: '@GPT 의견은?' });
    let r;
    for (let i = 0; i < 50; i++) {
      r = (await j('GET', `/api/rooms/${room.id}`)).body;
      if (!r.status.running && r.messages.length >= 2) break;
      await new Promise((ok) => setTimeout(ok, 20));
    }
    assert.deepEqual(r.messages.map((m) => m.author.name), ['You', 'GPT']);

    const sessions = (await j('GET', '/api/sessions')).body;
    assert.equal(sessions.length, 6);
    const { status, body: imported } = await j('POST', `/api/sessions/${sessions[0].id}/to-room`, { participants: [{ name: 'A' }] });
    assert.equal(status, 201);
    assert.ok(imported.messages.length > 0);
    assert.ok(imported.messages.every((m) => m.author.type === 'import'));

    const page = await fetch(base + '/');
    assert.match(await page.text(), /LLM Control Center/);
    assert.equal((await fetch(base + '/../package.json')).status, 404);
  } finally {
    server.close();
  }
});

test('CLI participants: prompt goes to a logged-in CLI, no API key involved', async () => {
  const { providers, chat } = await import('../src/providers.js');
  const dir = tmp();
  // Fake "gemini": echoes the prompt it got via -p; fake "claude": reads stdin.
  const gem = path.join(dir, 'gemini');
  fs.writeFileSync(gem, '#!/usr/bin/env node\nconst i=process.argv.indexOf("-p");console.log("GEM:"+process.argv.slice(2).join(" ").length+":"+process.argv[i+1].split("\\n").pop().slice(0,5));\n', { mode: 0o755 });
  const cla = path.join(dir, 'claude');
  fs.writeFileSync(cla, '#!/usr/bin/env node\nlet s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log("CLA:"+(s.includes("[You]: hi")?"ok":"missing")+":"+process.argv.slice(2).join(",")));\n', { mode: 0o755 });
  const bad = path.join(dir, 'codex');
  fs.writeFileSync(bad, '#!/bin/sh\necho "not logged in" >&2\nexit 3\n', { mode: 0o755 });
  const settings = { GEMINI_CLI_PATH: gem, CLAUDE_CLI_PATH: cla, CODEX_CLI_PATH: bad };
  const req = { model: '', system: '당신의 이름은 "G"입니다.', messages: [{ role: 'user', content: '[You]: hi' }] };
  assert.equal(providers['gemini-cli'].configured(settings), true);
  assert.match(await chat('gemini-cli', req, settings), /^GEM:\d+:위 대화에/);
  assert.equal(await chat('claude-cli', { ...req, model: 'sonnet' }, settings), 'CLA:ok:-p,--output-format,text,--model,sonnet,--tools,');
  await assert.rejects(chat('codex-cli', req, settings), /종료 코드 3: not logged in/);
  assert.equal(providers['gemini-cli'].configured({ GEMINI_CLI_PATH: path.join(dir, 'nope') }), false);
});

test('connected AIs join automatically, mocks step aside, missing ones are switched off', async () => {
  const store = new Store(tmp());
  let avail = [];
  const runner = new RoomRunner(store, { chatFn: async () => 'x', available: async () => avail });
  const room = store.saveRoom(makeRoom({}));
  let r = await runner.syncParticipants(room.id);
  assert.deepEqual(r.participants.map((p) => p.provider), ['mock', 'mock']); // nothing connected yet

  avail = [
    { id: 'gemini-cli', name: 'Gemini CLI', strengths: '긴 문서', defaultModel: '' },
    { id: 'groq', name: 'Groq', strengths: '빠른 답', defaultModel: '' },
  ];
  r = await runner.syncParticipants(room.id);
  assert.deepEqual(r.participants.map((p) => [p.name, p.enabled, p.auto]), [['Gemini', true, true], ['Groq', true, true]]);
  assert.equal(r.participants[0].strengths, '긴 문서');

  avail = [avail[0]];
  r = await runner.syncParticipants(room.id);
  assert.deepEqual(r.participants.map((p) => [p.name, p.enabled]), [['Gemini', true], ['Groq', false]]);

  // Rooms with auto off are left alone.
  const manual = store.saveRoom(makeRoom({ autoParticipants: false, participants: [{ name: 'Me', provider: 'mock' }] }));
  assert.deepEqual((await runner.syncParticipants(manual.id)).participants.map((p) => p.name), ['Me']);
});

test('lead mode: lead assigns parts, assignees answer, lead merges', async () => {
  const store = new Store(tmp());
  const calls = [];
  const runner = new RoomRunner(store, {
    available: async () => [],
    chatFn: async (_p, req) => {
      const who = req.system.match(/"(.+?)"/)[1];
      if (req.system.includes('JSON 한 개로만')) {
        calls.push(`${who}:plan`);
        return '알겠어요 {"plan":"코드는 Codex, 문서는 Gemini","assign":[{"name":"Codex","task":"코드 작성"},{"name":"@Gemini","task":"설명 정리"},{"name":"없는사람","task":"x"}]}';
      }
      calls.push(`${who}:${(req.system.match(/지금 할 일: (.*)/) || [])[1] || ''}`);
      return `${who} 답`;
    },
  });
  const room = store.saveRoom(
    makeRoom({ coverageCheck: false, participants: [{ name: 'Gemini', strengths: '문서' }, { name: 'Codex', strengths: '코드' }, { name: 'Groq' }] }),
  );
  const { run } = await runner.handleHuman(room.id, '로그인 기능 만들고 설명해줘');
  await run;
  assert.deepEqual(calls, ['Gemini:plan', 'Codex:팀장이 맡긴 일: 코드 작성', 'Gemini:팀장이 맡긴 일: 설명 정리', calls[3]]);
  assert.match(calls[3], /^Gemini:당신은 팀장입니다/);
  const msgs = store.getRoom(room.id).messages;
  assert.equal(msgs[1].kind, 'plan');
  assert.match(msgs[1].content, /• Codex: 코드 작성\n• Gemini: 설명 정리/);
  assert.equal(msgs.length, 5); // human, plan, Codex, Gemini, merge

  // Unparseable plan → everyone answers.
  const r2 = new RoomRunner(store, { available: async () => [], chatFn: async () => '모르겠어요' });
  const before = store.getRoom(room.id).messages.length;
  await (await r2.handleHuman(room.id, '안녕')).run;
  const after = store.getRoom(room.id).messages.slice(before);
  assert.deepEqual(after.map((m) => m.author.type), ['human', 'system', 'agent', 'agent', 'agent', 'agent']); // 3 answers + merge

  // @mention bypasses the lead; mode 'all' skips planning.
  const r3 = new RoomRunner(store, { available: async () => [], chatFn: async () => 'ok' });
  const s = store.getRoom(room.id);
  s.mode = 'all';
  store.saveRoom(s);
  const n = s.messages.length;
  await (await r3.handleHuman(room.id, '@Groq 너만')).run;
  assert.deepEqual(store.getRoom(room.id).messages.slice(n).map((m) => m.author.name), ['You', 'Groq']);
});

test('compare mode: answers in parallel, cross-check merge, reviewer checks numbers last', async () => {
  const store = new Store(tmp());
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const runner = new RoomRunner(store, {
    available: async () => [],
    chatFn: async (_p, req) => {
      const who = req.system.match(/"(.+?)"/)[1];
      const task = req.system.includes('검수 담당') ? 'review' : req.system.includes('교차검증') ? 'synth' : 'answer';
      calls.push(`${who}:${task}`);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      // Parallel answerers must not see each other's answers.
      if (task === 'answer') assert.ok(!req.messages.some((m) => /\[(Pickle|Gemini)\]/.test(m.content)));
      return `${who} ${task}`;
    },
  });
  const room = store.saveRoom(
    makeRoom({ mode: 'compare', coverageCheck: false, participants: [{ name: 'Pickle' }, { name: 'Gemini' }, { name: 'Muse' }] }),
  );
  assert.equal(store.getRoom(room.id).participants[2].role, 'reviewer'); // Muse defaults to reviewer
  await (await runner.handleHuman(room.id, '이번 달 일정 3개랑 예산 합계 알려줘')).run;
  assert.equal(maxInFlight, 2);
  assert.deepEqual(calls.slice(2), ['Pickle:synth', 'Muse:review']);
  const msgs = store.getRoom(room.id).messages;
  assert.deepEqual(msgs.map((m) => m.kind || '-'), ['-', 'parallel', 'parallel', 'synthesis', 'review']);
  assert.equal(msgs[1].group, msgs[2].group);
  assert.equal(msgs[3].group, msgs[1].group);

  // Manual synthesis by a chosen AI over HTTP-equivalent runner call.
  calls.length = 0;
  await runner.synthesize(room.id, msgs[1].group, { by: room.participants[1].id });
  assert.deepEqual(calls, ['Gemini:synth', 'Muse:review']);

  // Lead mode keeps the reviewer out of assignments and reviews after the merge.
  const lead = store.getRoom(room.id);
  lead.mode = 'lead';
  store.saveRoom(lead);
  const seen = [];
  const r2 = new RoomRunner(store, {
    available: async () => [],
    chatFn: async (_p, req) => {
      const who = req.system.match(/"(.+?)"/)[1];
      if (req.system.includes('JSON 한 개로만')) {
        assert.ok(!req.system.includes('- Muse'));
        return '{"plan":"p","assign":[{"name":"Pickle","task":"일정"},{"name":"Gemini","task":"예산"}]}';
      }
      seen.push(`${who}${req.system.includes('검수 담당') ? ':review' : ''}`);
      return 'ok';
    },
  });
  await (await r2.handleHuman(room.id, '정리해줘')).run;
  assert.deepEqual(seen, ['Pickle', 'Gemini', 'Pickle', 'Muse:review']);
});

test('pasted pictures reach the AIs, room reply settings: mention-only and follow-up rounds', async () => {
  const PNG = 'iVBORw0KGLAAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const seen = [];
  const { server } = createApp({
    available: async () => [],
    dataDir: tmp(),
    home: tmp(),
    chatFn: async (_p, req) => {
      seen.push({ who: req.system.match(/"(.+?)"/)[1], pics: req.messages.flatMap((m) => m.images || []) });
      return 'ok';
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const j = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const idle = async (id) => {
    for (let i = 0; i < 100; i++) {
      const { body } = await j('GET', `/api/rooms/${id}`);
      if (!body.status.running) return body;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('still running');
  };
  try {
    const { body: room } = await j('POST', '/api/rooms', { title: 'pics', mode: 'all', coverageCheck: false, autoParticipants: false, participants: [{ name: 'A' }, { name: 'B' }] });
    const sent = await j('POST', `/api/rooms/${room.id}/messages`, { content: '이 사진 봐줘', images: [`data:image/png;base64,${PNG}`] });
    assert.equal(sent.status, 201);
    assert.equal(sent.body.images.length, 1);
    await idle(room.id);
    assert.deepEqual(seen.map((s) => s.who), ['A', 'B']);
    assert.equal(seen[0].pics[0].mime, 'image/png');
    assert.equal(seen[0].pics[0].data, Buffer.from(PNG, 'base64').toString('base64'));
    const img = await fetch(`${base}/api/images/${sent.body.images[0].id}`);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal((await j('POST', `/api/rooms/${room.id}/messages`, { content: 'x', images: ['data:text/html;base64,PGI+'] })).status, 400);
    assert.equal((await j('GET', '/api/images/..%2F..%2Fsecret')).status, 404);

    // Only when called: plain messages get no answer, @A still does.
    await j('PATCH', `/api/rooms/${room.id}`, { respondWhen: 'mention' });
    seen.length = 0;
    await j('POST', `/api/rooms/${room.id}/messages`, { content: '그냥 메모' });
    await idle(room.id);
    assert.equal(seen.length, 0);
    await j('POST', `/api/rooms/${room.id}/messages`, { content: '@A 너는?' });
    await idle(room.id);
    assert.deepEqual(seen.map((s) => s.who), ['A']);

    // Follow-up: after answering, the AIs talk 1 more round among themselves.
    await j('PATCH', `/api/rooms/${room.id}`, { respondWhen: 'always', followUpRounds: 1 });
    seen.length = 0;
    await j('POST', `/api/rooms/${room.id}/messages`, { content: '토론해 봐' });
    await new Promise((r) => setTimeout(r, 50));
    await idle(room.id);
    assert.deepEqual(seen.map((s) => s.who), ['A', 'B', 'A', 'B']);
  } finally {
    server.close();
  }
});

test('CLI prompt says a picture was attached but cannot be seen', async () => {
  const { flattenPrompt } = await import('../src/cliProviders.js');
  const out = flattenPrompt({ system: 's', messages: [{ role: 'user', content: '[You]: 봐', images: [{ mime: 'image/png', data: 'x' }] }] });
  assert.match(out, /사진 1장이 첨부되어 있지만/);
});

test('copy & paste members (Pickle, Muse): prompt to copy, pasted reply, skip, stop', async () => {
  const store = new Store(tmp());
  const room = store.saveRoom(
    makeRoom({
      mode: 'lead',
      participants: [
        { name: '피클', provider: 'manual', strengths: '일정' },
        { name: 'Gemini', provider: 'mock' },
        { name: 'Muse', provider: 'manual' },
      ],
    }),
  );
  // Planner is the non-manual member; it assigns to 피클 (manual) and Gemini.
  const planner = new RoomRunner(store, {
    available: async () => [],
    chatFn: async (_p, req) =>
      req.system.includes('JSON 한 개로만')
        ? '{"plan":"p","assign":[{"name":"피클","task":"일정 정리"},{"name":"Gemini","task":"예산"}]}'
        : 'Gemini 답',
  });
  const next = () =>
    new Promise((resolve) => {
      const on = (e) => {
        if (e.roomId === room.id && e.type === 'message' && e.data.kind === 'manual') {
          planner.off('event', on);
          resolve(e.data);
        }
      };
      planner.on('event', on);
    });
  const turn = next();
  const { run } = await planner.handleHuman(room.id, '다음 주 일정이랑 예산 합계');
  const ask = await turn;
  assert.equal(ask.author.name, '피클');
  assert.match(ask.prompt, /팀장이 맡긴 일: 일정 정리/);
  assert.match(ask.prompt, /다음 주 일정이랑 예산 합계/);
  assert.deepEqual(planner.status(room.id).waiting, [ask.requestId]);
  const museTurn = next();
  planner.answerManual(ask.requestId, '월 회의, 수 치과, 금 저녁. 합계 12,000원');
  // Muse reviews last, through copy & paste too; skip it.
  const review = await museTurn;
  assert.equal(review.author.name, 'Muse');
  assert.match(review.prompt, /검수 담당/);
  planner.answerManual(review.requestId, null);
  await run;
  const msgs = store.getRoom(room.id).messages;
  const pasted = msgs.find((m) => m.pasted);
  assert.equal(pasted.author.name, '피클');
  assert.match(pasted.content, /12,000원/);
  assert.match(msgs.at(-1).content, /Muse: 건너뛰었어요/);
  assert.equal(msgs.find((m) => m.kind === 'plan').author.name, 'Gemini'); // manual member isn't the default lead

  // Stop while waiting ends the turn.
  const s = store.getRoom(room.id);
  s.mode = 'all';
  store.saveRoom(s);
  const t2 = next();
  const r2 = (await planner.handleHuman(room.id, '@피클 하나 더')).run;
  await t2;
  planner.stop(room.id);
  await r2;
  assert.match(store.getRoom(room.id).messages.at(-1).content, /멈춰서 건너뛰었어요/);
  assert.deepEqual(planner.status(room.id).waiting, []);
});
