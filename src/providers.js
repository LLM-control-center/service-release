// Provider adapters. Each takes a normalized request and returns plain text.
//   chat({ model, system, messages: [{role:'user'|'assistant', content:string, images?:[{mime,data(base64)}]}] }, settings) -> string
//   listModels(settings) -> string[]
// Raw fetch is used on purpose so the app has zero npm dependencies and
// works with any OpenAI-compatible local server (LM Studio, vLLM, llama.cpp...).

import { geminiCli, codexCli, claudeCli } from './cliProviders.js';

const env = (settings, key) => settings[key] || process.env[key] || '';

async function postJson(url, body, headers = {}, signal) {
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

// Message shapes with pasted images, per API family.
const toAnthropic = (messages) =>
  messages.map((m) =>
    m.images?.length
      ? { role: m.role, content: [...m.images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } })), { type: 'text', text: m.content }] }
      : { role: m.role, content: m.content },
  );
const toOpenAI = (messages) =>
  messages.map((m) =>
    m.images?.length
      ? { role: m.role, content: [{ type: 'text', text: m.content }, ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } }))] }
      : { role: m.role, content: m.content },
  );

const anthropic = {
  label: 'Claude API (유료 키)',
  defaultModel: 'claude-opus-5-5',
  configured: (s) => !!env(s, 'ANTHROPIC_API_KEY'),
  headers: (s) => ({
    'x-api-key': env(s, 'ANTHROPIC_API_KEY'),
    'anthropic-version': '2023-06-01',
  }),
  async chat({ model, system, messages, signal }, s) {
    const data = await postJson(
      'https://api.anthropic.com/v1/messages',
      { model, max_tokens: 4096, system: system || undefined, messages: toAnthropic(messages) },
      this.headers(s),
      signal,
    );
    if (data.stop_reason === 'refusal') return '(응답이 거절되었습니다)';
    return data.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  },
  async listModels(s) {
    const data = await getJson('https://api.anthropic.com/v1/models?limit=100', this.headers(s));
    return data.data.map((m) => m.id);
  },
};

const openai = {
  label: 'OpenAI API / OpenAI 호환 서버',
  defaultModel: 'gpt-6.2-sol',
  configured: (s) => !!env(s, 'OPENAI_API_KEY') || !!env(s, 'OPENAI_BASE_URL'),
  base: (s) => (env(s, 'OPENAI_BASE_URL') || 'https://api.openai.com/v1').replace(/\/$/, ''),
  headers: (s) => (env(s, 'OPENAI_API_KEY') ? { authorization: `Bearer ${env(s, 'OPENAI_API_KEY')}` } : {}),
  async chat({ model, system, messages, signal }, s) {
    const msgs = system ? [{ role: 'system', content: system }, ...toOpenAI(messages)] : toOpenAI(messages);
    const data = await postJson(`${this.base(s)}/chat/completions`, { model, messages: msgs }, this.headers(s), signal);
    return data.choices?.[0]?.message?.content ?? '';
  },
  async listModels(s) {
    const data = await getJson(`${this.base(s)}/models`, this.headers(s));
    return data.data.map((m) => m.id).sort();
  },
};

const gemini = {
  label: 'Gemini API (무료 키 가능)',
  defaultModel: 'gemini-3.6-flash',
  free: true,
  configured: (s) => !!env(s, 'GEMINI_API_KEY'),
  async chat({ model, system, messages, signal }, s) {
    const body = {
      contents: messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [...(m.images || []).map((i) => ({ inline_data: { mime_type: i.mime, data: i.data } })), { text: m.content }],
      })),
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    const data = await postJson(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      body,
      { 'x-goog-api-key': env(s, 'GEMINI_API_KEY') },
      signal,
    );
    return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  },
  async listModels(s) {
    const data = await getJson('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
      'x-goog-api-key': env(s, 'GEMINI_API_KEY'),
    });
    return data.models
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => m.name.replace(/^models\//, ''));
  },
};

// Free-tier hosted APIs that speak the OpenAI chat-completions protocol.
function openaiCompatible({ label, keyName, base, defaultModel, filter = () => true }) {
  return {
    label,
    defaultModel,
    free: true,
    configured: (s) => !!env(s, keyName),
    headers: (s) => ({ authorization: `Bearer ${env(s, keyName)}` }),
    async chat({ model, system, messages, signal }, s) {
      const msgs = system ? [{ role: 'system', content: system }, ...toOpenAI(messages)] : toOpenAI(messages);
      const data = await postJson(`${base}/chat/completions`, { model, messages: msgs }, this.headers(s), signal);
      return data.choices?.[0]?.message?.content ?? '';
    },
    async listModels(s) {
      const data = await getJson(`${base}/models`, this.headers(s));
      return data.data.map((m) => m.id).filter(filter).sort();
    },
  };
}

// OpenRouter: free key, ":free" models (about 50 requests/day without credits).
const openrouter = openaiCompatible({
  label: 'OpenRouter 무료 모델 (무료 키)',
  keyName: 'OPENROUTER_API_KEY',
  base: 'https://openrouter.ai/api/v1',
  defaultModel: 'openrouter/free', // routes to an available free model
  filter: (id) => id.endsWith(':free') || id === 'openrouter/free',
});

// Groq: free key with a daily request quota.
const groq = openaiCompatible({
  label: 'Groq (무료 키)',
  keyName: 'GROQ_API_KEY',
  base: 'https://api.groq.com/openai/v1',
  defaultModel: '', // first model from Groq's list
});

// Hugging Face Inference Providers router. Needs an HF token with the
// "Inference Providers" permission; usage is billed to HF credits (PRO
// includes a small monthly amount, free accounts have none).
const huggingface = openaiCompatible({
  label: 'Hugging Face (토큰, 크레딧 필요)',
  keyName: 'HF_TOKEN',
  base: 'https://router.huggingface.co/v1',
  defaultModel: '', // first model the router lists
});
huggingface.free = false;

const ollama = {
  label: 'Ollama (내 컴퓨터, 무료)',
  defaultModel: 'llama3.2',
  free: true,
  configured: () => true,
  base: (s) => (env(s, 'OLLAMA_BASE_URL') || 'http://127.0.0.1:11434').replace(/\/$/, ''),
  async chat({ model, system, messages, signal }, s) {
    const plain = messages.map((m) => (m.images?.length ? { role: m.role, content: m.content, images: m.images.map((i) => i.data) } : { role: m.role, content: m.content }));
    const msgs = system ? [{ role: 'system', content: system }, ...plain] : plain;
    const data = await postJson(`${this.base(s)}/api/chat`, { model, messages: msgs, stream: false }, {}, signal);
    return data.message?.content ?? '';
  },
  async listModels(s) {
    const data = await getJson(`${this.base(s)}/api/tags`);
    return data.models.map((m) => m.name);
  },
};

// Offline provider for trying the UI and for tests: no key, no network.
const mock = {
  label: 'Mock (테스트용, 키 불필요)',
  defaultModel: 'echo',
  free: true,
  configured: () => true,
  async chat({ model, system, messages }) {
    await new Promise((r) => setTimeout(r, Number(process.env.MOCK_DELAY_MS ?? 300)));
    if ((system || '').includes('JSON 한 개로만')) {
      // Lead planning request: hand one part to each of the first two team members.
      const names = [...system.matchAll(/^- ([^:]+):/gm)].map((m) => m[1]).slice(0, 2);
      return JSON.stringify({ plan: '(Mock) 둘로 나눠 맡길게요', assign: names.map((name, i) => ({ name, task: i ? '반대 관점 정리' : '핵심 답변' })) });
    }
    const last = [...messages].reverse().find((m) => m.role === 'user');
    const who = (system || '').match(/당신의 이름은 "([^"]+)"/)?.[1] || model;
    const snippet = (last?.content || '').split('\n').pop().replace(/^\[[^\]]+\]: /, '').slice(0, 60);
    const pics = messages.reduce((n, m) => n + (m.images?.length || 0), 0);
    return `(${who}) 방금 "${snippet}" 라는 말을 들었어요.${pics ? ` 사진 ${pics}장도 봤어요.` : ''} 대화 턴 ${messages.length}.`;
  },
  async listModels() {
    return ['echo'];
  },
};

// Copy & paste bridge for apps with no API (Pickle, Muse, ChatGPT/Claude apps on a
// subscription…). The room shows the prompt to copy and waits for the pasted reply;
// see RoomRunner._manual. It cannot be called outside a room.
const manual = {
  label: '복사·붙여넣기 (피클·Muse·ChatGPT 앱 등, 키 불필요)',
  defaultModel: '',
  free: true,
  manual: true,
  configured: () => true,
  async chat() {
    throw new Error('복사·붙여넣기 참가자는 대화방 안에서만 답할 수 있어요');
  },
  async listModels() {
    return [];
  },
};

// Order = order in the UI: free options first.
export const providers = {
  'gemini-cli': geminiCli,
  'codex-cli': codexCli,
  'claude-cli': claudeCli,
  ollama,
  gemini,
  openrouter,
  groq,
  huggingface,
  anthropic,
  openai,
  manual,
  mock,
};

export function providerInfo(settings) {
  return Object.entries(providers).map(([id, p]) => ({
    id,
    label: p.label,
    defaultModel: p.defaultModel,
    configured: p.configured(settings),
    free: !!p.free,
  }));
}

export async function chat(providerId, req, settings) {
  const p = providers[providerId];
  if (!p) throw new Error(`Unknown provider: ${providerId}`);
  let model = req.model || p.defaultModel;
  // API providers with no fixed default: use the first model they list.
  if (!model && !providerId.endsWith('-cli') && !p.manual) model = (await p.listModels(settings))[0];
  return p.chat({ ...req, model }, settings);
}

export async function listModels(providerId, settings) {
  const p = providers[providerId];
  if (!p) throw new Error(`Unknown provider: ${providerId}`);
  return p.listModels(settings);
}
