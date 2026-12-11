// Omission check: list what the person asked for, find where the answer covers
// each item, and verify in code that every quoted passage really is in the answer.
// An AI can claim "covered" for something it skipped; a quote that is not in the
// answer text gives that away.

export const COVERAGE_PROMPT = [
  '당신은 누락 점검기입니다. [요청]에서 사용자가 답에 꼭 들어가길 원한 항목을 하나씩 나누세요.',
  '"3개", "모두", "각각"처럼 개수나 범위를 말했으면 그만큼 항목으로 나누세요. 항목은 최대 20개입니다.',
  '각 항목마다 [답]에서 그 항목을 다룬 부분을 원문 그대로 짧게(40자 이내) 복사해 quote에 넣으세요. 다루지 않았으면 quote를 null로 두세요.',
  '원문에 없는 말을 quote에 지어내지 마세요.',
  '다른 말 없이 JSON 하나만 출력하세요: {"items":[{"need":"요청한 항목","quote":"답에서 복사한 부분 또는 null"}]}',
].join('\n');

const norm = (t) => String(t || '').toLowerCase().replace(/[\s.,!?·:;"'“”‘’()[\]{}<>~\-–—_*#`|/\\]+/g, '');

// True when the quote (or nearly all of its words) appears in the answer.
export function quoteFound(quote, answer) {
  const q = norm(quote);
  if (!q) return false;
  const a = norm(answer);
  if (a.includes(q)) return true;
  const words = String(quote).split(/\s+/).map(norm).filter((w) => w.length >= 2);
  if (words.length < 2) return false;
  const hit = words.filter((w) => a.includes(w)).length;
  return hit / words.length >= 0.8;
}

// items: [{need, quote}] → [{need, quote, covered, reason}]
export function verifyCoverage(items, answer) {
  return (Array.isArray(items) ? items : [])
    .slice(0, 20)
    .map((i) => ({ need: String(i?.need || '').trim().slice(0, 200), quote: i?.quote == null ? null : String(i.quote).slice(0, 200) }))
    .filter((i) => i.need)
    .map((i) => {
      if (!i.quote) return { ...i, covered: false, reason: '답에 없음' };
      if (!quoteFound(i.quote, answer)) return { ...i, covered: false, reason: '근거로 댄 문장이 답에 없음' };
      return { ...i, covered: true };
    });
}

export function summarizeCoverage(results) {
  const missing = results.filter((r) => !r.covered);
  const lines = [
    missing.length ? `누락 체크: 요청 ${results.length}개 중 ${missing.length}개가 빠졌어요.` : `누락 체크: 요청한 ${results.length}개를 모두 다뤘어요.`,
    ...results.map((r) => (r.covered ? `✓ ${r.need}` : `✗ ${r.need} (${r.reason})`)),
  ];
  return { text: lines.join('\n'), bad: missing.length };
}
