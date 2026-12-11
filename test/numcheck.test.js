import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evalArith, parseNumber, findInlineCalcs, runChecks, sameNumber } from '../src/numcheck.js';
import { Store } from '../src/store.js';
import { RoomRunner, makeRoom } from '../src/rooms.js';

test('arithmetic is computed in code, not by eval', () => {
  assert.equal(evalArith('4500*2+3000'), 12000);
  assert.equal(evalArith('12,500 + 3,000'), 15500);
  assert.equal(evalArith('(10 - 4) × 3 ÷ 2'), 9);
  assert.equal(evalArith('-3 + 5'), 2);
  assert.equal(evalArith('1.2만 + 3천'), 15000);
  assert.equal(evalArith('200 * 15%'), 30);
  assert.equal(evalArith('1/0'), null);
  assert.equal(evalArith('process.exit()'), null);
  assert.equal(evalArith('2 +'), null);
  assert.equal(parseNumber('12,000원'), 12000);
  assert.equal(parseNumber('1.5만'), 15000);
  assert.equal(parseNumber('약 3개'), null);
  assert.ok(sameNumber(100 / 3, 33.33));
  assert.ok(!sameNumber(100 / 3, 33.4));
});

test('written-out calculations are found and checked', () => {
  const found = findInlineCalcs('커피와 빵 4,500 × 2 + 3,000 = 11,000원이고, 교통비 1,250 + 1,250 = 2,500원입니다. 날짜 2026-12-11.');
  assert.deepEqual(found.map((f) => [f.expr, f.claimed]), [
    ['4,500 × 2 + 3,000', '11,000'],
    ['1,250 + 1,250', '2,500'],
  ]);
  const r = runChecks([...found, { what: '합계', expr: '4500*2+3000', claimed: '11,000원' }, { what: '같은 것', expr: '4500*2+3000', claimed: '11000' }]);
  const bad = r.filter((x) => x.ok === false);
  assert.ok(bad.some((x) => x.actual === 12000));
  assert.ok(r.some((x) => x.ok === true && x.actual === 2500));
  assert.equal(r.filter((x) => x.expr === '4500*2+3000').length, 1); // duplicates merged
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'llmcc-'));

test('final answer numbers are rechecked; the reviewer gets the result, or the author fixes it', async () => {
  const store = new Store(tmp());
  const seen = [];
  const runner = new RoomRunner(store, {
    available: async () => [],
    chatFn: async (_p, req) => {
      if (req.system.includes('계산 추출기')) {
        seen.push({ who: 'extract', last: req.messages.at(-1).content });
        return '{"checks":[{"what":"합계","expr":"4500*2+3000","claimed":"11,000원"},{"what":"교통","expr":"1250*2","claimed":"2500"}]}';
      }
      const who = req.system.match(/이름은 "(.+?)"/)[1];
      seen.push({ who, system: req.system });
      return who === '피클' ? '커피 2잔과 빵, 합계 11,000원. 교통비 2,500원.' : '검수: 고쳤어요';
    },
  });
  const room = store.saveRoom(makeRoom({ mode: 'all', coverageCheck: false, participants: [{ name: '피클' }, { name: 'Muse' }] }));
  await (await runner.handleHuman(room.id, '커피 4,500원 2잔, 빵 3,000원, 버스 1,250원 왕복 합계')).run;
  const msgs = store.getRoom(room.id).messages;
  assert.deepEqual(msgs.map((m) => m.kind || m.author.name), ['You', '피클', 'numcheck', 'review']);
  const check = msgs[2];
  assert.equal(check.author.name, '숫자 검산');
  assert.match(check.content, /2개 중 1개가 틀렸어요/);
  assert.match(check.content, /✗ 합계: 4500\*2\+3000 = 12,000 \(답에는 11,000원\)/);
  assert.match(seen.find((s) => s.who === 'extract').last, /합계 11,000원/);
  assert.match(seen.find((s) => s.who === 'Muse').system, /코드로 확인한 결과[\s\S]*✗ 합계/);

  // No reviewer: the author is asked to fix the wrong number.
  const r2 = store.getRoom(room.id);
  r2.participants[1].enabled = false;
  store.saveRoom(r2);
  seen.length = 0;
  await (await runner.handleHuman(room.id, '다시')).run;
  const tail = store.getRoom(room.id).messages.slice(-3);
  assert.deepEqual(tail.map((m) => m.kind), [undefined, 'numcheck', 'fix']);
  assert.match(seen.at(-1).system, /수정:/);

  // Turned off per room.
  const r3 = store.getRoom(room.id);
  r3.numberCheck = false;
  store.saveRoom(r3);
  const n = r3.messages.length;
  await (await runner.handleHuman(room.id, '또')).run;
  assert.deepEqual(store.getRoom(room.id).messages.slice(n).map((m) => m.kind || m.author.name), ['You', '피클']);
});
