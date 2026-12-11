// Mechanical number checking: AIs (Pickle especially) slip on arithmetic, so
// calculations in an answer are recomputed here in code instead of trusting words.
// No eval(): a tiny arithmetic parser handles + - * / × ÷ ( ) and %.

// "12,500" → 12500, "1.2만" → 12000, "3천" → 3000, "15%" → 15. Returns null if not a number.
export function parseNumber(raw) {
  const s = String(raw ?? '').replace(/[\s,]/g, '').replace(/[원개명건시간분초회번장권%₩$€]+$/u, '');
  const m = /^(-?\d+(?:\.\d+)?)(만|천|억)?$/.exec(s);
  if (!m) return null;
  const mult = { 만: 1e4, 천: 1e3, 억: 1e8 }[m[2]] || 1;
  return Number(m[1]) * mult;
}

// Evaluate an arithmetic expression. Returns a number, or null if it is not plain arithmetic.
export function evalArith(expr) {
  const src = String(expr ?? '')
    .replace(/×|x(?=\s*[\d(])/g, '*')
    .replace(/÷/g, '/')
    .replace(/(\d),(?=\d{3}\b)/g, '$1');
  const tokens = [];
  const re = /\s*(?:(\d+(?:\.\d+)?)(만|천|억)?(%)?|([-+*/()]))/gy;
  let m;
  let pos = 0;
  while (pos < src.length) {
    re.lastIndex = pos;
    m = re.exec(src);
    if (!m || m[0] === '') {
      if (/^\s*$/.test(src.slice(pos))) break;
      return null;
    }
    pos = re.lastIndex;
    if (m[1] !== undefined) {
      let v = Number(m[1]) * ({ 만: 1e4, 천: 1e3, 억: 1e8 }[m[2]] || 1);
      if (m[3]) v /= 100;
      tokens.push({ n: v });
    } else tokens.push({ op: m[4] });
  }
  let i = 0;
  const peek = () => tokens[i];
  function primary() {
    const t = tokens[i++];
    if (!t) throw 0;
    if (t.n !== undefined) return t.n;
    if (t.op === '-') return -primary();
    if (t.op === '+') return primary();
    if (t.op === '(') {
      const v = sum();
      if (tokens[i++]?.op !== ')') throw 0;
      return v;
    }
    throw 0;
  }
  function product() {
    let v = primary();
    while (peek() && (peek().op === '*' || peek().op === '/')) {
      const op = tokens[i++].op;
      const r = primary();
      if (op === '/' && r === 0) throw 0;
      v = op === '*' ? v * r : v / r;
    }
    return v;
  }
  function sum() {
    let v = product();
    while (peek() && (peek().op === '+' || peek().op === '-')) {
      const op = tokens[i++].op;
      v = op === '+' ? v + product() : v - product();
    }
    return v;
  }
  try {
    if (!tokens.length) return null;
    const v = sum();
    return i === tokens.length && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

// Same value, allowing for rounding in the claimed figure (e.g. 33.33 for 100/3).
export function sameNumber(actual, claimed) {
  if (actual === claimed) return true;
  const decimals = (String(claimed).split('.')[1] || '').length;
  const tol = Math.max(0.5 * 10 ** -decimals, Math.abs(actual) * 1e-9);
  return Math.abs(actual - claimed) <= tol + 1e-12;
}

// Calculations written out in the text itself, like "3,000 + 4,500 = 7,500".
export function findInlineCalcs(text) {
  const out = [];
  const re = /((?:[(\d][\d.,]*\s*(?:만|천|억)?%?\s*[)]*\s*[-+*/×÷x]\s*)+[(\d][\d.,]*\s*(?:만|천|억)?%?[)]*)\s*=\s*(-?[\d.,]+\s*(?:만|천|억)?)/g;
  for (const m of String(text).matchAll(re)) out.push({ what: m[0].trim(), expr: m[1].trim(), claimed: m[2].trim() });
  return out;
}

// checks: [{what, expr, claimed}] → each with actual and ok (null when it could not be computed).
export function runChecks(checks) {
  const seen = new Set();
  const out = [];
  for (const c of checks) {
    const expr = String(c.expr || '').trim();
    const key = expr.replace(/[\s,]/g, '') + '=' + (parseNumber(c.claimed) ?? String(c.claimed));
    if (!expr || seen.has(key)) continue;
    seen.add(key);
    const actual = evalArith(expr);
    const claimed = parseNumber(c.claimed);
    const ok = actual == null || claimed == null ? null : sameNumber(actual, claimed);
    out.push({ what: String(c.what || expr).slice(0, 200), expr, claimed: String(c.claimed), actual, ok });
  }
  return out;
}

export const fmt = (n) => (n == null ? '?' : Number.isInteger(n) ? n.toLocaleString('en-US') : String(Math.round(n * 1e6) / 1e6));

export const EXTRACT_PROMPT = [
  '당신은 계산 추출기입니다. 아래 [검산할 답]에서 계산으로 나온 숫자(합계, 차이, 개수, 평균, 비율, 날짜·시간 계산 등)를 모두 찾아,',
  '대화에 나온 원래 숫자만 써서 다시 계산할 수 있는 산수식으로 바꾸세요. 식에는 숫자와 + - * / ( ) 만 쓰세요.',
  '예: 답에 "커피 4,500원 2잔과 빵 3,000원, 합계 11,000원"이 있으면 {"what":"합계","expr":"4500*2+3000","claimed":"11000"}.',
  '계산하지 말고 식만 쓰세요. 계산이 없으면 빈 목록을 주세요.',
  '다른 말 없이 JSON 하나만 출력하세요: {"checks":[{"what":"무엇","expr":"식","claimed":"답에 적힌 값"}]}',
].join('\n');

export function summarize(results) {
  const bad = results.filter((r) => r.ok === false);
  const good = results.filter((r) => r.ok === true);
  const lines = [
    bad.length ? `숫자 검산: ${results.length}개 중 ${bad.length}개가 틀렸어요.` : `숫자 검산: ${good.length}개 계산이 모두 맞아요.`,
    ...results.map((r) =>
      r.ok === false
        ? `✗ ${r.what}: ${r.expr} = ${fmt(r.actual)} (답에는 ${r.claimed})`
        : r.ok === true
          ? `✓ ${r.what}: ${r.expr} = ${fmt(r.actual)}`
          : `? ${r.what}: 계산할 수 없는 식 (${r.expr})`,
    ),
  ];
  return { text: lines.join('\n'), bad: bad.length };
}
