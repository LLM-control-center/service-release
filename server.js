// LLM Control Center — local server (zero npm dependencies).
//   node server.js        → http://127.0.0.1:4317
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './src/store.js';
import { providerInfo, listModels, chat as providerChat } from './src/providers.js';
import { setupStatus, recommend, readyProviders } from './src/setup.js';
import { RoomRunner, makeRoom, makeParticipant } from './src/rooms.js';
import { SessionLibrary } from './src/importers/index.js';
import { makeGuard, SECURITY_HEADERS, isLoopback } from './src/security.js';
import { SyncEngine } from './src/sync/engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SECRET_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'HF_TOKEN'];
const SETTING_KEYS = [...SECRET_KEYS, 'OPENAI_BASE_URL', 'OLLAMA_BASE_URL', 'GEMINI_CLI_PATH', 'CODEX_CLI_PATH', 'CLAUDE_CLI_PATH', 'CUSTOM_SOURCES'];
const SOURCE_LABEL = { 'claude-code': 'Claude Code', codex: 'Codex', 'gemini-cli': 'Gemini CLI', 'copilot-cli': 'Copilot CLI', opencode: 'OpenCode', pi: 'pi', chatgpt: 'ChatGPT', 'claude-ai': 'Claude.ai', upload: '업로드' };

export function createApp({
  dataDir = process.env.LLMCC_DATA || path.join(__dirname, 'data'),
  home,
  chatFn,
  available,
  limits,
  syncFetch,
  syncLive = true,
  syncKdf,
  deviceName,
  token = process.env.LLMCC_TOKEN || '',
  allowedHosts = (process.env.LLMCC_ALLOWED_HOSTS || '').split(',').filter(Boolean),
} = {}) {
  const guard = makeGuard({ token, allowedHosts });
  const store = new Store(dataDir);
  const runner = new RoomRunner(store, {
    ...(chatFn ? { chatFn } : {}),
    ...(limits ? { limits } : {}),
    // AIs connected right now (mock excluded), best first; used for auto participants.
    available: available || (async () => (await readyProviders(store.getSettings(), { home })).filter((a) => a.id !== 'mock')),
  });
  const library = new SessionLibrary({
    home,
    importsDir: store.importsDir(),
    customSources: () => (Array.isArray(store.getSettings().CUSTOM_SOURCES) ? store.getSettings().CUSTOM_SOURCES : []),
  });
  const sseClients = new Map(); // roomId -> Set<res>

  // Account sync (optional): local-first, end-to-end encrypted, via a relay.
  const sync = new SyncEngine({
    store,
    dir: path.join(dataDir, 'sync'),
    localSessions: library,
    live: syncLive,
    ...(syncFetch ? { fetchImpl: syncFetch } : {}),
    ...(syncKdf ? { kdf: syncKdf } : {}),
    ...(deviceName ? { deviceName } : {}),
    onRemoteChange: ({ rooms, deleted }) => {
      for (const id of [...rooms, ...deleted]) {
        for (const res of sseClients.get(id) || []) res.write(`event: synced\ndata: ${JSON.stringify({ roomId: id, deleted: deleted.has(id) })}\n\n`);
      }
    },
  });
  const getSession = (id) => (String(id).startsWith('r_') ? sync.remoteSession(id) : library.get(id));

  runner.on('event', ({ roomId, type, data }) => {
    for (const res of sseClients.get(roomId) || []) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  });
  // Jobs cut off by the last shutdown can be resumed from the room.
  runner.recover();

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };

  const readBody = (req, limit = 300 * 1024 * 1024) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(new Error('body too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  const readJson = async (req) => {
    const buf = await readBody(req, 30 * 1024 * 1024); // room for a few pasted pictures
    return buf.length ? JSON.parse(buf.toString('utf8')) : {};
  };

  // Fire-and-forget a long-running room task; errors surface as system messages.
  const background = (roomId, promise) =>
    promise.catch((err) => runner.addSystemMessage(roomId, `오류: ${err.message}`));

  const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const serveStatic = (res, urlPath) => {
    const pub = path.join(__dirname, 'public');
    const file = path.join(pub, urlPath === '/' ? 'index.html' : path.normalize(urlPath));
    if (!file.startsWith(pub + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': (MIME[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8' });
    fs.createReadStream(file).pipe(res);
  };

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const m = (re) => p.match(re);
    let g;

    if (!p.startsWith('/api/')) return serveStatic(res, p);

    // Host / Origin / Sec-Fetch-Site / access-token checks for every request
    // (API and pages) happen before routing, in makeGuard (src/security.js):
    // other websites can't call the API (CSRF, e.g. logging the app into an
    // attacker's sync account) and DNS-rebinding hosts are refused.

    // ---- providers & settings ----
    if (p === '/api/providers' && req.method === 'GET') return send(res, 200, providerInfo(store.getSettings()));
    if ((g = m(/^\/api\/providers\/([\w-]+)\/models$/))) {
      try {
        return send(res, 200, { models: await listModels(g[1], store.getSettings()) });
      } catch (err) {
        return send(res, 200, { models: [], error: err.message });
      }
    }
    // AI 연결 도우미: status + recommendations, and a one-shot connection test.
    if (p === '/api/setup' && req.method === 'GET') {
      const items = await setupStatus(store.getSettings(), { home });
      return send(res, 200, recommend(items, url.searchParams.get('need') || 'free'));
    }
    if ((g = m(/^\/api\/providers\/([\w-]+)\/test$/)) && req.method === 'POST') {
      const body = await readJson(req);
      const started = Date.now();
      try {
        const reply = await Promise.race([
          (chatFn || providerChat)(
            g[1],
            { model: body.model || '', system: '연결 테스트입니다. 아주 짧게 답하세요.', messages: [{ role: 'user', content: '한 문장으로 인사해 주세요.' }] },
            store.getSettings(),
          ),
          new Promise((_, rej) => setTimeout(() => rej(new Error('90초 안에 응답이 없어요')), 90000).unref()),
        ]);
        return send(res, 200, { ok: true, reply: String(reply).trim().slice(0, 300), ms: Date.now() - started });
      } catch (err) {
        return send(res, 200, { ok: false, error: err.message });
      }
    }
    if (p === '/api/settings' && req.method === 'GET') {
      const s = store.getSettings();
      const out = {};
      for (const k of SETTING_KEYS) {
        const v = s[k] || (k === 'CUSTOM_SOURCES' ? [] : '');
        out[k] = SECRET_KEYS.includes(k) ? (v ? '•••' + v.slice(-4) : '') : v;
        out[k + '_fromEnv'] = !v && !!process.env[k];
      }
      return send(res, 200, out);
    }
    if (p === '/api/settings' && req.method === 'PUT') {
      const body = await readJson(req);
      const patch = {};
      for (const k of SETTING_KEYS) if (k in body && !String(body[k]).startsWith('•••')) patch[k] = body[k];
      if ('CUSTOM_SOURCES' in patch) {
        if (!Array.isArray(patch.CUSTOM_SOURCES)) return send(res, 400, { error: 'CUSTOM_SOURCES must be an array' });
        patch.CUSTOM_SOURCES = patch.CUSTOM_SOURCES.filter((c) => c && typeof c.path === 'string' && c.path.trim())
          .map((c) => ({ label: String(c.label || '').trim(), path: c.path.trim() }));
        if (!patch.CUSTOM_SOURCES.length) patch.CUSTOM_SOURCES = null;
      }
      store.saveSettings(patch);
      return send(res, 200, { ok: true });
    }

    // ---- rooms ----
    if (p === '/api/rooms' && req.method === 'GET') return send(res, 200, store.listRooms());
    if (p === '/api/rooms' && req.method === 'POST') {
      const room = store.saveRoom(makeRoom(await readJson(req)));
      return send(res, 201, (await runner.syncParticipants(room.id)) || room);
    }
    if ((g = m(/^\/api\/rooms\/([\w-]+)$/))) {
      let room = store.getRoom(g[1]);
      if (!room) return send(res, 404, { error: 'room not found' });
      if (req.method === 'GET') {
        if (!runner.status(room.id).running) room = (await runner.syncParticipants(room.id)) || room;
        return send(res, 200, { ...room, status: runner.status(room.id) });
      }
      if (req.method === 'DELETE') {
        runner.stop(room.id);
        store.deleteRoom(room.id);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'PATCH') {
        const body = await readJson(req);
        if (body.title !== undefined) room.title = body.title;
        if (body.topic !== undefined) room.topic = body.topic;
        if (Array.isArray(body.participants)) room.participants = body.participants.map(makeParticipant);
        if (['lead', 'compare', 'all'].includes(body.mode)) room.mode = body.mode;
        if (typeof body.autoParticipants === 'boolean') room.autoParticipants = body.autoParticipants;
        if (body.leadId !== undefined) room.leadId = body.leadId || null;
        if (body.respondWhen === 'always' || body.respondWhen === 'mention') room.respondWhen = body.respondWhen;
        if (typeof body.numberCheck === 'boolean') room.numberCheck = body.numberCheck;
        if (typeof body.coverageCheck === 'boolean') room.coverageCheck = body.coverageCheck;
        if (body.followUpRounds !== undefined) room.followUpRounds = Math.max(0, Math.min(10, Number(body.followUpRounds) || 0));
        if (body.clearMessages) room.messages = [];
        store.saveRoom(room);
        return send(res, 200, room);
      }
    }
    if ((g = m(/^\/api\/rooms\/([\w-]+)\/events$/))) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`event: status\ndata: ${JSON.stringify(runner.status(g[1]))}\n\n`);
      if (!sseClients.has(g[1])) sseClients.set(g[1], new Set());
      sseClients.get(g[1]).add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => {
        clearInterval(ping);
        sseClients.get(g[1])?.delete(res);
      });
      return;
    }
    if ((g = m(/^\/api\/rooms\/([\w-]+)\/(messages|respond|auto|stop|synthesize|paste|resume|debate)$/)) && req.method === 'POST') {
      const [, id, action] = g;
      const room = store.getRoom(id);
      if (!room) return send(res, 404, { error: 'room not found' });
      const body = await readJson(req);
      const busy = runner.status(id).running;
      if (action === 'stop') return send(res, 200, { stopped: runner.stop(id) });
      if (action === 'paste') {
        // Reply pasted from an app (Pickle, Muse, ChatGPT app…), or skip with reply:null.
        const reply = body.reply == null ? null : String(body.reply).trim();
        if (reply === '') return send(res, 400, { error: '붙여 넣은 답이 비어 있어요' });
        const w = runner.waiting.get(String(body.requestId || ''));
        if (!w || w.roomId !== id) return send(res, 404, { error: '이미 답했거나 기다리는 요청이 아니에요' });
        runner.answerManual(String(body.requestId), reply);
        return send(res, 200, { ok: true });
      }
      if (busy) return send(res, 409, { error: 'AI들이 대화 중입니다. 멈춘 뒤 다시 시도하세요.' });
      if (action === 'messages') {
        const content = String(body.content || '').trim();
        // Pasted pictures arrive as data URLs and are stored as files.
        const images = [];
        for (const d of (Array.isArray(body.images) ? body.images : []).slice(0, 4)) {
          const mm = /^data:(image\/[\w+.-]+);base64,(.+)$/s.exec(String(d));
          if (!mm) return send(res, 400, { error: '사진 형식을 읽지 못했어요' });
          const buf = Buffer.from(mm[2], 'base64');
          if (buf.length > 5 * 1024 * 1024) return send(res, 413, { error: '사진은 한 장에 5MB까지 붙일 수 있어요' });
          try {
            images.push(store.saveImage(buf, mm[1]));
          } catch (err) {
            return send(res, 400, { error: err.message });
          }
        }
        if (!content && !images.length) return send(res, 400, { error: 'empty message' });
        // @이름 → 그 AI만, 팀장 모드 → 팀장이 나눠 맡김, 아니면 모두 차례로.
        const { msg, run } = await runner.handleHuman(id, content || '(사진)', { respond: body.respond === 'none' ? 'none' : 'auto', images });
        background(id, run);
        return send(res, 201, msg);
      }
      if (action === 'respond') {
        background(id, runner.respond(id, body.agentIds));
        return send(res, 202, { ok: true });
      }
      if (action === 'debate') {
        // { topic, rounds?, sides?: "찬성, 반대" | [..], judgeId?, debaterIds? }
        let run;
        try {
          run = runner.debate(id, body);
        } catch (err) {
          return send(res, 400, { error: err.message });
        }
        background(id, run);
        return send(res, 202, { ok: true });
      }
      if (action === 'resume') {
        try {
          background(id, runner.resume(id));
        } catch (err) {
          return send(res, 400, { error: err.message });
        }
        return send(res, 202, { ok: true });
      }
      if (action === 'synthesize') {
        const group = String(body.group || '');
        if (!room.messages.some((x) => x.group === group)) return send(res, 400, { error: '비교할 답을 찾지 못했습니다' });
        background(id, runner.synthesize(id, group, { by: body.by }));
        return send(res, 202, { ok: true });
      }
      if (action === 'auto') {
        const rounds = Math.max(1, Math.min(50, Number(body.rounds) || 3));
        background(id, runner.autoRun(id, { rounds, kickoff: body.kickoff ? String(body.kickoff) : undefined }));
        return send(res, 202, { ok: true });
      }
    }

    if ((g = m(/^\/api\/images\/([\w.]+)$/)) && req.method === 'GET') {
      const file = store.imagePath(g[1]);
      if (!file) return send(res, 404, { error: 'not found' });
      const ext = path.extname(file).slice(1);
      res.writeHead(200, { 'content-type': ext === 'jpg' ? 'image/jpeg' : `image/${ext}`, 'cache-control': 'private, max-age=31536000, immutable' });
      return fs.createReadStream(file).pipe(res);
    }

    // ---- account sync ----
    if (p === '/api/sync' && req.method === 'GET') return send(res, 200, sync.info());
    if ((g = m(/^\/api\/sync\/(signup|login|logout|now|password)$/)) && req.method === 'POST') {
      const body = await readJson(req);
      try {
        if (g[1] === 'password') return send(res, 200, await sync.changePassword(body));
        if (g[1] === 'signup') return send(res, 201, await sync.signUp(body));
        if (g[1] === 'login') return send(res, 201, await sync.logIn(body));
        if (g[1] === 'logout') return send(res, 200, await sync.logOut());
        await sync.syncNow();
        return send(res, 200, sync.info());
      } catch (err) {
        return send(res, err.status === 401 || err.status === 409 ? err.status : 400, { error: err.message });
      }
    }
    if (p === '/api/sync/options' && req.method === 'PUT') {
      try {
        return send(res, 200, sync.setOptions(await readJson(req)));
      } catch (err) {
        return send(res, 400, { error: err.message });
      }
    }
    if (p === '/api/sync/devices' && req.method === 'GET') {
      try {
        return send(res, 200, { devices: await sync.devices() });
      } catch (err) {
        return send(res, 400, { error: err.message });
      }
    }
    if ((g = m(/^\/api\/sync\/devices\/([\w-]+)$/)) && req.method === 'DELETE') {
      try {
        return send(res, 200, await sync.removeDevice(g[1]));
      } catch (err) {
        return send(res, 400, { error: err.message });
      }
    }

    // ---- session library ----
    if (p === '/api/sources' && req.method === 'GET') return send(res, 200, library.sources());
    if (p === '/api/sessions' && req.method === 'GET') {
      const source = url.searchParams.get('source') || undefined;
      const q = (url.searchParams.get('q') || '').toLowerCase();
      // Sessions uploaded by the account's other devices (e.g. CLI logs from the Mac).
      const remote = sync
        .remoteSessions()
        .filter((s) => (!source || s.source === source) && (!q || `${s.title} ${s.project || ''}`.toLowerCase().includes(q)))
        .map(({ messages, ...meta }) => meta);
      const list = [...library.list({ source, q: q || undefined }), ...remote].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      return send(res, 200, list);
    }
    if (p === '/api/sessions/upload' && req.method === 'POST') {
      try {
        const buf = await readBody(req);
        return send(res, 201, library.saveUpload(url.searchParams.get('name'), buf));
      } catch (err) {
        return send(res, 400, { error: err.message });
      }
    }
    if ((g = m(/^\/api\/sessions\/([\w.-]+)$/)) && req.method === 'GET') {
      const s = getSession(g[1]);
      return s ? send(res, 200, s) : send(res, 404, { error: 'session not found' });
    }
    // Continue an imported session in a room: its transcript becomes the room's history.
    if ((g = m(/^\/api\/sessions\/([\w.-]+)\/to-room$/)) && req.method === 'POST') {
      const s = getSession(g[1]);
      if (!s) return send(res, 404, { error: 'session not found' });
      const body = await readJson(req);
      const label = SOURCE_LABEL[s.source] || s.source;
      const room = makeRoom({
        title: `[${label}] ${s.title}`.slice(0, 100),
        topic: body.topic || `${label}에서 가져온 대화를 이어서 논의합니다.`,
        participants: body.participants || [],
      });
      const now = new Date().toISOString();
      room.messages = s.messages.map((msg, i) => ({
        id: `m_imp${i}`,
        createdAt: msg.timestamp || now,
        imported: true,
        author:
          msg.role === 'user'
            ? { type: 'import', id: 'import-user', name: `User (${label})` }
            : { type: 'import', id: 'import-ai', name: label },
        content: msg.content,
      }));
      store.saveRoom(room);
      return send(res, 201, room);
    }

    send(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (!guard(req, res)) return;
    route(req, res).catch((err) => {
      if (!res.headersSent) send(res, 500, { error: err.message });
      else res.end();
    });
  });
  return { server, store, runner, library, sync };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4317);
  const host = process.env.HOST || '127.0.0.1'; // local only by default: API keys live here
  if (!isLoopback(host) && String(process.env.LLMCC_TOKEN || '').length < 16) {
    console.error('HOST를 이 컴퓨터 밖으로 열려면 LLMCC_TOKEN(16자 이상)을 정해야 해요. 예: LLMCC_TOKEN=$(openssl rand -hex 24)');
    process.exit(1);
  }
  const { server } = createApp();
  server.listen(port, host, () => console.log(`LLM Control Center → http://${host}:${port}`));
}
