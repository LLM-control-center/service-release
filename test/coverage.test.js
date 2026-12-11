import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { quoteFound, verifyCoverage } from '../src/coverage.js';
import { Store } from '../src/store.js';
import { RoomRunner, makeRoom } from '../src/rooms.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'llmcc-'));
const fast = { turnTimeoutMs: 1000, retries: 0, retryBaseMs: 1, maxCallsPerRun: 60 };

test('a claimed quote must really be in the answer', () => {
  const answer = '월요일 10시 팀 회의, 수요일 3시 치과 예약.';
  assert.ok(quoteFound('수요일 3시 치과', answer));
  assert.ok(quoteFound('월요일  10시   팀회의', answer)); // spacing differences
  assert.ok(!quoteFound('금요일 7시 저녁 약속', answer)); // made up
  const r = verifyCoverage(
    [
      { need: '월요일 일정', quote: '월요일 10시 팀 회의' },
      { need: '수요일 일정', quote: '수요일 3시 치과' },
      { need: '금요일 일정', quote: '금요일 7시 저녁' },
      { need: '예산 합계', quote: null },
      { need: '' },
    ],
    answer,
  );
  assert.deepEqual(r.map((x) => [x.need, x.covered]), [
    ['월요일 일정', true],
    ['수요일 일정', true],
    ['금요일 일정', false],
    ['예산 합계', false],
  ]);
  assert.equal(r[2].reason, '근거로 댄 문장이 답에 없음');
});

test('missing items are flagged; two reviewers review separately and the lead rules', async () => {
  const store = new Store(tmp());
  const seen = [];
  let active = 0;
  let maxActive = 0;
  const runner = new RoomRunner(store, {
    limits: fast,
    chatFn: async (_p, req) => {
      if (req.system.includes('누락 점검기')) {
        seen.push('coverage');
        return '{"items":[{"need":"월요일 일정","quote":"월 10시 회의"},{"need":"금요일 일정","quote":"금 7시 저녁"},{"need":"예산 합계","quote":null}]}';
      }
      if (req.system.includes('계산 추출기')) return '{"checks":[]}';
      const n = req.system.match(/이름은 "(.+?)"/)[1];
      const kind = req.system.includes('검수자 여러 명') ? 'adjudicate' : req.system.includes('검수 담당') ? 'review' : 'answer';
      seen.push(`${n}:${kind}`);
      if (kind === 'review') {
        assert.match(req.system, /✗ 금요일 일정 \(근거로 댄 문장이 답에 없음\)/);
        assert.ok(!req.messages.some((m) => /\[(Muse|Claude Duet)\]/.test(m.content))); // no peeking at the other review
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 15));
        active--;
        return n === 'Muse' ? '검수: • 예산 합계 누락 → 추가' : '검수:\n문제 없음';
      }
      return kind === 'adjudicate' ? '판정: 예산 누락 받아들임' : '월 10시 회의, 수 3시 치과.';
    },
  });
  const room = store.saveRoom(
    makeRoom({
      mode: 'all',
      participants: [{ name: '피클' }, { name: 'Muse' }, { name: 'Claude Duet', role: 'reviewer' }],
    }),
  );
  await (await runner.handleHuman(room.id, '월·수·금 일정이랑 예산 합계 정리해줘')).run;
  const msgs = store.getRoom(room.id).messages;
  assert.deepEqual(msgs.map((m) => m.kind || m.author.name), ['You', '피클', 'coverage', 'review', 'review', 'adjudication']);
  assert.match(msgs[2].content, /요청 3개 중 2개가 빠졌어요/);
  assert.equal(maxActive, 2);
  assert.equal(msgs[5].author.name, '피클'); // lead = first non-manual worker

  // Both reviewers find nothing and checks are clean → no ruling needed.
  const r2 = new RoomRunner(store, {
    limits: fast,
    chatFn: async (_p, req) => {
      if (req.system.includes('누락 점검기')) return '{"items":[{"need":"인사","quote":"안녕하세요"},{"need":"이름","quote":"피클입니다"}]}';
      if (req.system.includes('검수 담당')) return '검수: 문제 없음';
      return '안녕하세요, 피클입니다';
    },
  });
  const before = store.getRoom(room.id).messages.length;
  await (await r2.handleHuman(room.id, '인사하고 이름 말해줘')).run;
  assert.deepEqual(store.getRoom(room.id).messages.slice(before).map((m) => m.kind || m.author.name), ['You', '피클', 'coverage', 'review', 'review']);

  // No reviewer: the author fills in what's missing.
  const solo = store.saveRoom(makeRoom({ mode: 'all', numberCheck: false, participants: [{ name: '피클' }] }));
  const r3 = new RoomRunner(store, {
    limits: fast,
    chatFn: async (_p, req) =>
      req.system.includes('누락 점검기') ? '{"items":[{"need":"A","quote":"A는 1"},{"need":"B","quote":null}]}' : req.system.includes('수정:') ? '수정: A는 1, B는 2' : 'A는 1',
  });
  await (await r3.handleHuman(solo.id, 'A랑 B 알려줘')).run;
  assert.deepEqual(store.getRoom(solo.id).messages.map((m) => m.kind || m.author.name), ['You', '피클', 'coverage', 'fix']);
});

test('weaknesses reach the lead so mismatched work is not assigned', async () => {
  const { CATALOG } = await import('../src/setup.js');
  const duet = CATALOG.find((c) => c.id === 'manual-duet');
  assert.match(duet.strengths, /개발/);
  assert.match(CATALOG.find((c) => c.id === 'manual-pickle').weaknesses, /아이폰 전용/);
  const store = new Store(tmp());
  let plan;
  const runner = new RoomRunner(store, {
    limits: fast,
    chatFn: async (_p, req) => {
      if (req.system.includes('JSON 한 개로만')) plan = req.system;
      return '{}';
    },
  });
  const room = store.saveRoom(
    makeRoom({
      numberCheck: false,
      coverageCheck: false,
      participants: [
        { name: 'Gemini' },
        { name: '피클', provider: 'manual', strengths: '약속 잡기', weaknesses: '업무·개발 일은 맞지 않음' },
      ],
    }),
  );
  runner.stop(room.id);
  const { run } = await runner.handleHuman(room.id, '앱 만들어줘');
  setTimeout(() => runner.stop(room.id), 50);
  await run;
  assert.match(plan, /- 피클: 약속 잡기 \(약점: 업무·개발 일은 맞지 않음\)/);
  assert.match(plan, /약점에 해당하는 일은 그 팀원에게 맡기지 마세요/);
});
