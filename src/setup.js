// "AI 연결 도우미": what each AI needs, whether it is ready on this computer,
// and which ones to recommend for a given need (free / local / quality).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { providers } from './providers.js';

// cost: 'free' (no payment at all), 'free-quota' (free with daily limits), 'paid'
// where: 'local' (runs on this computer), 'cloud'
// quality: rough 1–3 guide for recommendation order only.
export const CATALOG = [
  {
    id: 'gemini-cli',
    strengths: '아주 긴 문서와 자료 정리, 최신 정보와 구글 지식, 여러 관점 요약',
    name: 'Gemini CLI',
    kind: 'cli',
    cost: 'free-quota',
    where: 'cloud',
    quality: 3,
    summary: '개인 Google 계정으로 로그인하면 키 없이 무료 할당량(하루 약 1,000회 요청)으로 쓸 수 있어요.',
    steps: [
      { text: 'Node.js가 있다면 터미널에서 설치', command: 'npm install -g @google/gemini-cli' },
      { text: '한 번 실행해서 "Login with Google"로 로그인', command: 'gemini' },
    ],
    login: (home) => fs.existsSync(path.join(home, '.gemini', 'oauth_creds.json')),
  },
  {
    id: 'codex-cli',
    strengths: '코드 작성·수정·디버깅, 단계별 구현 계획, 기술적 정확성',
    name: 'Codex CLI',
    kind: 'cli',
    cost: 'free-quota',
    where: 'cloud',
    quality: 3,
    summary: 'ChatGPT 계정으로 로그인해서 써요. ChatGPT Free도 되지만 사용량이 적어요.',
    steps: [
      { text: '터미널에서 설치', command: 'npm install -g @openai/codex' },
      { text: 'ChatGPT 계정으로 로그인', command: 'codex login' },
    ],
    login: (home) => fs.existsSync(path.join(home, '.codex', 'auth.json')),
  },
  {
    id: 'ollama',
    strengths: '인터넷 없이 내 컴퓨터에서 처리해야 하는 개인적이거나 민감한 내용, 짧고 가벼운 질문',
    name: 'Ollama',
    kind: 'local',
    cost: 'free',
    where: 'local',
    quality: 1,
    summary: '내 컴퓨터에서 모델을 돌려서 완전히 무료이고 인터넷도 필요 없어요. Hugging Face의 GGUF 모델도 받아서 쓸 수 있어요.',
    steps: [
      { text: 'Ollama 설치', link: 'https://ollama.com/download' },
      { text: '가벼운 모델 받기', command: 'ollama pull llama3.2' },
      { text: '(선택) Hugging Face 모델 받기: hf.co/<사용자>/<저장소> 형식', command: 'ollama pull hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF' },
    ],
  },
  {
    id: 'gemini',
    strengths: '아주 긴 문서와 자료 정리, 최신 정보와 구글 지식, 여러 관점 요약',
    name: 'Gemini API',
    kind: 'key',
    cost: 'free-quota',
    where: 'cloud',
    quality: 3,
    keyName: 'GEMINI_API_KEY',
    summary: 'Google AI Studio에서 결제 없이 키를 받아요. 무료 등급은 분당·일일 요청 수 제한이 있어요.',
    steps: [{ text: 'Google AI Studio에서 API 키 만들기', link: 'https://aistudio.google.com/apikey' }],
  },
  {
    id: 'groq',
    strengths: '아주 빠른 짧은 답변, 아이디어를 빠르게 많이 내기',
    name: 'Groq',
    kind: 'key',
    cost: 'free-quota',
    where: 'cloud',
    quality: 2,
    keyName: 'GROQ_API_KEY',
    summary: '결제 없이 키를 받을 수 있고 응답이 아주 빨라요. 하루 요청 수 제한이 있어요.',
    steps: [{ text: 'Groq 콘솔에서 API 키 만들기', link: 'https://console.groq.com/keys' }],
  },
  {
    id: 'openrouter',
    strengths: '다양한 오픈 모델의 다른 시각, 두 번째 의견',
    name: 'OpenRouter 무료 모델',
    kind: 'key',
    cost: 'free-quota',
    where: 'cloud',
    quality: 2,
    keyName: 'OPENROUTER_API_KEY',
    summary: '키 하나로 여러 회사의 무료 모델(:free)을 써요. 크레딧이 없으면 하루 약 50회예요.',
    steps: [{ text: 'OpenRouter에서 API 키 만들기', link: 'https://openrouter.ai/keys' }],
  },
  {
    id: 'huggingface',
    strengths: '오픈 모델의 다른 시각, 특정 분야 특화 모델',
    name: 'Hugging Face',
    kind: 'key',
    cost: 'paid',
    where: 'cloud',
    quality: 2,
    keyName: 'HF_TOKEN',
    summary: '수많은 오픈 모델을 한 토큰으로 써요. 무료 계정에는 사용 크레딧이 없어서 PRO(월 크레딧 포함)나 크레딧 구매가 필요해요. 무료로 쓰려면 Ollama로 HF 모델을 받아 쓰세요.',
    steps: [{ text: '"Inference Providers" 권한이 있는 토큰 만들기', link: 'https://huggingface.co/settings/tokens/new?ownUserPermissions=inference.serverless.write&tokenType=fineGrained' }],
  },
  {
    id: 'claude-cli',
    strengths: '섬세한 글쓰기와 문서 다듬기, 코드 리뷰와 설계, 꼼꼼한 추론',
    name: 'Claude Code',
    kind: 'cli',
    cost: 'paid',
    where: 'cloud',
    quality: 3,
    summary: 'Claude Pro/Max 구독 로그인으로 써요. 무료 Claude 플랜에는 포함되지 않아요.',
    steps: [
      { text: '터미널에서 설치', command: 'npm install -g @anthropic-ai/claude-code' },
      { text: '실행 후 /login 으로 Claude 계정 로그인', command: 'claude' },
    ],
    login: (home) => fs.existsSync(path.join(home, '.claude', '.credentials.json')) || null, // macOS keeps it in Keychain: unknown
  },
  {
    id: 'anthropic',
    strengths: '섬세한 글쓰기와 문서 다듬기, 코드 리뷰와 설계, 꼼꼼한 추론',
    name: 'Claude API',
    kind: 'key',
    cost: 'paid',
    where: 'cloud',
    quality: 3,
    keyName: 'ANTHROPIC_API_KEY',
    summary: '사용한 만큼 결제하는 Claude API 키예요.',
    steps: [{ text: 'Claude Console에서 API 키 만들기', link: 'https://platform.claude.com/settings/keys' }],
  },
  {
    id: 'openai',
    strengths: '폭넓은 일반 지식, 구조화된 답변, 코드와 데이터 처리',
    name: 'OpenAI API',
    kind: 'key',
    cost: 'paid',
    where: 'cloud',
    quality: 3,
    keyName: 'OPENAI_API_KEY',
    summary: '사용한 만큼 결제하는 OpenAI API 키예요. LM Studio 같은 로컬 서버 주소를 넣으면 무료로도 쓸 수 있어요.',
    steps: [{ text: 'OpenAI 플랫폼에서 API 키 만들기', link: 'https://platform.openai.com/api-keys' }],
  },
  // Apps without an API: joined through copy & paste in the room.
  {
    id: 'manual-pickle',
    provider: 'manual',
    roomName: '피클',
    role: 'worker',
    share: 'minimal', // security not independently verified: only the current request
    strengths: '친구 에이전트와 대화해 약속 시간·장소 맞추기, 사람별 공유 범위 설정, 격리된 결제(일회용 카드)',
    weaknesses: '아이폰 전용, 업무·개발 일은 맞지 않음, 숫자·누락 실수가 잦아 검수가 필요, 나에 대한 정보를 많이 줘야 잘함',
    name: '피클 (Pickle)',
    kind: 'manual',
    cost: 'free-quota',
    where: 'cloud',
    quality: 2,
    summary: '피클은 공개 API가 없어서 복사·붙여넣기로 참여해요. 차례가 오면 대화방에 피클에게 보낼 글이 뜨고, 피클 앱에 붙여 넣은 뒤 받은 답을 다시 붙여 넣으면 돼요.',
    steps: [{ text: '휴대폰의 피클 앱에서 하루 무료 사용량으로 쓸 수 있어요' }],
  },
  {
    id: 'manual-muse',
    provider: 'manual',
    roomName: 'Muse',
    role: 'reviewer',
    share: 'minimal', // reported privacy issues: only the current request and its answer
    strengths: '기억과 백그라운드 작업, 예약·쇼핑·일정 같은 생활 대행, 전체 결과 검수(숫자·누락 잡아내기)',
    weaknesses: '허락 없이 메일을 읽으려 했다는 사용자 보고, 아마존 접속 차단, 개인정보 신뢰 문제, 한국 지원 불확실',
    name: 'Muse',
    kind: 'manual',
    cost: 'free-quota',
    where: 'cloud',
    quality: 3,
    summary: 'Muse도 공개 API가 없어서 복사·붙여넣기로 참여해요. 검수 역할로 들어가서, 최종 답이 나오면 검수할 글이 떠요.',
    steps: [{ text: 'Mac의 Muse 앱에 붙여 넣고 받은 답을 다시 붙여 넣어요' }],
  },
  {
    id: 'manual-duet',
    provider: 'manual',
    roomName: 'Claude Duet',
    role: 'worker',
    strengths: '조사·문서·코드 같은 긴 일을 끝까지 처리, Claude Code로 실제 개발, 노션·Figma·Supabase 등 업무 도구 연결, 할 일 관리와 아침 브리핑',
    weaknesses: '친구 에이전트와 연결 없음, 한국에서 결제 지갑 연결 불가, 메신저 안에서는 못 씀, 일부 사이트는 브라우저를 막음',
    name: 'Claude Duet',
    kind: 'manual',
    cost: 'paid',
    where: 'cloud',
    quality: 3,
    summary: 'Anthropic의 개인 에이전트 앱이에요(Pro·Max 등 유료 구독에 포함). 다른 프로그램이 말을 걸 공개 API가 없어서 복사·붙여넣기로 참여해요. 참가자 설정에서 역할을 "검수"로 바꾸면 검수자로도 쓸 수 있어요.',
    steps: [{ text: '휴대폰의 Claude Duet 앱이나 claude.ai의 Duet에 붙여 넣고 받은 답을 다시 붙여 넣어요' }],
  },
  {
    id: 'manual-app',
    provider: 'manual',
    roomName: 'ChatGPT 앱',
    role: 'worker',
    strengths: '',
    name: '구독 중인 AI 앱 (ChatGPT·Claude·Gemini 앱 등)',
    kind: 'manual',
    cost: 'free',
    where: 'cloud',
    quality: 3,
    summary: 'API 키 없이 쓰는 구독(또는 무료) 계정을 그대로 써요. 대화방에 뜬 글을 그 앱에 붙여 넣고 답을 가져오면 돼요. 추가한 뒤 참가자 이름을 바꿔도 돼요.',
    steps: [{ text: '평소 쓰는 AI 앱이나 웹사이트를 열어 두세요' }],
  },
];

async function ollamaStatus(settings) {
  const base = (settings.OLLAMA_BASE_URL || process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(1500) });
    const data = await res.json();
    const models = (data.models || []).map((m) => m.name);
    return models.length
      ? { status: 'ready', detail: `모델 ${models.length}개 설치됨`, defaultModel: models[0] }
      : { status: 'needs-setup', detail: '실행 중이지만 받은 모델이 없어요' };
  } catch {
    return { status: 'not-installed', detail: 'Ollama가 실행 중이 아니에요' };
  }
}

export async function setupStatus(settings, { home = process.env.LLMCC_HOME || os.homedir() } = {}) {
  const out = [];
  for (const item of CATALOG) {
    const p = providers[item.provider || item.id];
    let st;
    if (item.kind === 'manual') st = { status: 'ready', detail: '복사·붙여넣기로 참여 (키·설치 불필요)' };
    else if (item.id === 'ollama') st = await ollamaStatus(settings);
    else if (item.kind === 'cli') {
      if (!p.configured(settings)) st = { status: 'not-installed', detail: '설치되어 있지 않아요' };
      else {
        const loggedIn = item.login ? item.login(home) : null;
        st = loggedIn === false
          ? { status: 'needs-login', detail: '설치됨, 로그인이 필요해요' }
          : { status: 'ready', detail: loggedIn ? '설치·로그인됨' : '설치됨 (테스트로 로그인 확인)' };
      }
    } else {
      st = p.configured(settings) ? { status: 'ready', detail: '키 등록됨' } : { status: 'needs-key', detail: '키가 필요해요' };
    }
    const { login, ...rest } = item;
    out.push({ ...rest, label: p.label, defaultModel: p.defaultModel, ...st });
  }
  return out;
}

// Order by: ready first, then fit for the chosen need, then quality.
export function recommend(items, need = 'free') {
  const fits = (i) =>
    need === 'free' ? i.cost !== 'paid' : need === 'local' ? i.where === 'local' : need === 'quality' ? i.quality >= 3 : true;
  const costRank = { free: 0, 'free-quota': 1, paid: 2 };
  const score = (i) =>
    (fits(i) ? 0 : 200) + (i.status === 'ready' ? 0 : 100) + (i.kind === 'manual' ? 150 : 0) + (need === 'quality' ? -i.quality * 5 : costRank[i.cost] * 5 - i.quality);
  return [...items]
    .sort((a, b) => score(a) - score(b))
    .map((i) => ({ ...i, fits: fits(i), reason: reasonFor(i, need) }));
}

function reasonFor(i, need) {
  if (i.kind === 'manual') return '키 없이 앱에서 복사·붙여넣기로';
  if (i.status === 'ready') return '지금 바로 쓸 수 있어요';
  if (need === 'free' && i.cost === 'free') return '완전 무료';
  if (need === 'free' && i.cost === 'free-quota') return '결제 없이 무료 할당량으로';
  if (need === 'local' && i.where === 'local') return '인터넷 없이 내 컴퓨터에서';
  if (need === 'quality' && i.quality >= 3) return '성능이 좋은 편';
  return '';
}

// AIs that can join a room right now, best first. Cached briefly because
// rooms ask on every message and the Ollama probe is a network call.
let readyCache = { at: 0, key: '', value: [] };
export async function readyProviders(settings, opts = {}) {
  const key = JSON.stringify(settings);
  if (Date.now() - readyCache.at < 10000 && readyCache.key === key) return readyCache.value;
  const items = await setupStatus(settings, opts);
  const value = items
    .filter((i) => i.status === 'ready' && i.kind !== 'manual') // copy & paste members are added by hand
    .sort((a, b) => b.quality - a.quality)
    .map((i) => ({ id: i.id, name: i.name, strengths: i.strengths, quality: i.quality, defaultModel: i.defaultModel || '' }));
  readyCache = { at: Date.now(), key, value };
  return value;
}
