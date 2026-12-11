// Front-end for LLM Control Center (vanilla JS, no build step).
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const api = async (method, url, body, raw) => {
  const res = await fetch(url, {
    method,
    headers: raw ? {} : { 'content-type': 'application/json' },
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
};

const state = { pending: [], providers: [], rooms: [], room: null, es: null, sessionId: null, typing: new Map(), modelCache: {} };
const SOURCE_LABEL = { 'claude-code': 'Claude Code', codex: 'Codex', 'gemini-cli': 'Gemini CLI', 'copilot-cli': 'Copilot CLI', opencode: 'OpenCode', pi: 'pi', chatgpt: 'ChatGPT', 'claude-ai': 'Claude.ai', upload: '업로드' };
const fmtTime = (t) => (t ? new Date(t).toLocaleString() : '');

function showView(name) {
  for (const v of ['empty', 'room', 'session', 'settings']) $(`#view-${v}`).classList.toggle('hidden', v !== name);
}

// ---------- tabs ----------
$$('.tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    $$('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    const tab = b.dataset.tab;
    $('#side-rooms').classList.toggle('hidden', tab !== 'rooms');
    $('#side-sessions').classList.toggle('hidden', tab !== 'sessions');
    if (tab === 'settings') {
      showView('settings');
      loadSync().then((s) => s.signedIn && loadSyncDevices());
      loadSettings();
      loadSetup();
    } else if (tab === 'sessions') {
      loadSessions();
      showView(state.sessionId ? 'session' : 'empty');
    } else showView(state.room ? 'room' : 'empty');
  }),
);

// ---------- rooms ----------
async function loadRooms() {
  state.rooms = await api('GET', '/api/rooms');
  const ul = $('#room-list');
  ul.innerHTML = '';
  for (const r of state.rooms) {
    const li = document.createElement('li');
    li.className = state.room?.id === r.id ? 'active' : '';
    li.innerHTML = `<div class="name"></div><div class="meta"></div>`;
    $('.name', li).textContent = r.title;
    $(".meta", li).textContent = `${r.run ? "● 진행 중 · " : r.interrupted ? "⏸ 멈춤 · " : ""}${r.participants.map((p) => p.name).join(", ") || "참가자 없음"} · ${r.messageCount}개`;
    li.onclick = () => openRoom(r.id);
    ul.appendChild(li);
  }
}

// Starting participants: AIs that work right now without payment, else Mock.
const NICE_NAMES = { 'gemini-cli': 'Gemini', 'codex-cli': 'Codex', 'claude-cli': 'Claude', gemini: 'Gemini', openrouter: 'OpenRouter', groq: 'Groq', huggingface: 'HF', ollama: 'Ollama', anthropic: 'Claude', openai: 'GPT' };
function defaultParticipants() {
  const personas = ['낙관적인 기획자', '꼼꼼한 비평가', '현실적인 실무자'];
  const ready = state.providers.filter((p) => p.configured && p.id !== 'mock' && p.id !== 'ollama');
  const free = ready.filter((p) => p.free);
  const picks = (free.length >= 2 ? free : ready).slice(0, 3);
  if (picks.length < 2) return [0, 1].map((i) => ({ name: `Mock-${'AB'[i]}`, provider: 'mock', model: 'echo', persona: personas[i] }));
  return picks.map((p, i) => ({ name: NICE_NAMES[p.id] || p.id, provider: p.id, model: p.defaultModel, persona: personas[i] }));
}

$('#new-room').onclick = async () => {
  state.providers = await api('GET', '/api/providers');
  const room = await api('POST', '/api/rooms', { title: '새 대화방' }); // connected AIs join automatically
  await loadRooms();
  openRoom(room.id);
};

async function openRoom(id) {
  const room = await api('GET', `/api/rooms/${id}`);
  state.room = room;
  state.typing.clear();
  showView('room');
  $('#room-title').value = room.title;
  $('#room-topic').value = room.topic;
  renderRoomControls();
  renderMessages();
  renderParticipants();
  setStatus(room.status);
  $('#resume').hidden = !room.interrupted;
  $$('#room-list li').forEach((li, i) => li.classList.toggle('active', state.rooms[i]?.id === id));

  state.es?.close();
  const es = new EventSource(`/api/rooms/${id}/events`);
  state.es = es;
  es.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    if (!state.room.messages.some((m) => m.id === msg.id)) state.room.messages.push(msg);
    appendMessage(msg, true);
  });
  es.addEventListener('typing', (e) => {
    const t = JSON.parse(e.data);
    if (t.done) state.typing.delete(t.agentId);
    else state.typing.set(t.agentId, t.name);
    $('#typing').textContent = state.typing.size ? `${[...state.typing.values()].join(', ')} 입력 중…` : '';
  });
  es.addEventListener('status', (e) => setStatus(JSON.parse(e.data)));
  // Changed on another device: reload the room (or leave it if it was deleted there).
  es.addEventListener('synced', async (e) => {
    const d = JSON.parse(e.data);
    if (state.room?.id !== d.roomId) return;
    if (d.deleted) {
      state.room = null;
      state.es?.close();
      showView('empty');
    } else {
      const fresh = await api('GET', `/api/rooms/${d.roomId}`).catch(() => null);
      if (!fresh || state.room?.id !== d.roomId) return;
      state.room = fresh;
      if (document.activeElement !== $('#room-title')) $('#room-title').value = fresh.title;
      if (document.activeElement !== $('#room-topic')) $('#room-topic').value = fresh.topic;
      renderRoomControls();
      renderMessages();
      renderParticipants();
    }
    loadRooms();
  });
  es.addEventListener('retry', (e) => {
    const d = JSON.parse(e.data);
    $('#run-status').textContent = `일시적인 오류라서 다시 시도하는 중 (${d.attempt}번째)…`;
  });
  es.addEventListener('participants', (e) => {
    state.room.participants = JSON.parse(e.data);
    renderParticipants();
    renderRoomControls();
  });
}

function setStatus(s) {
  state.status = s;
  $$('.manual-card').forEach(refreshManualCard);
  const running = s?.running;
  $('#auto-start').disabled = running;
  $('#debate-open').disabled = running;
  $('#stop').disabled = !running;
  $('#run-status').textContent = running
    ? s.waiting?.length
      ? '앱에서 받은 답을 붙여 넣기를 기다리는 중…'
      : s.mode === 'debate'
      ? `토론 중 (${s.round}/${s.rounds} 라운드)`
      : s.mode === 'auto'
      ? `자동 대화 중 (${s.round}/${s.rounds} 라운드)`
      : `응답 중…${s.calls ? ` (AI 호출 ${s.calls}/${s.maxCalls})` : ''}`
    : '';
  if (!running) loadRooms();
}

function colorFor(author) {
  return state.room?.participants.find((p) => p.id === author.id)?.color || '#555';
}

// A copy & paste member's turn: the prompt to copy, and a box for the app's reply.
function manualEl(m) {
  const div = document.createElement('div');
  div.className = 'msg manual-card';
  div.dataset.request = m.requestId;
  div.style.borderLeftColor = colorFor({ id: m.agentId });
  div.innerHTML = `<div class="who"><span class="name"></span><span class="model">복사·붙여넣기</span></div>
    <div class="body"></div>
    <details><summary>보낼 글 보기</summary><pre class="prompt"></pre></details>
    <div class="manual-actions"><button type="button" class="primary copy">보낼 글 복사</button></div>
    <textarea class="reply" rows="3" placeholder="앱에서 받은 답을 여기에 붙여 넣으세요"></textarea>
    <div class="manual-actions"><button type="button" class="ghost skip">건너뛰기</button><button type="button" class="primary send">답 넣기</button></div>
    <div class="small muted done"></div>`;
  $('.name', div).textContent = `${m.author.name}의 차례`;
  $('.body', div).textContent = m.content;
  $('.prompt', div).textContent = m.prompt || '';
  const copy = $('.copy', div);
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(m.prompt || '');
      copy.textContent = '복사됨 ✓';
    } catch {
      $('details', div).open = true;
      copy.textContent = '아래 글을 직접 복사해 주세요';
    }
  };
  const post = async (reply) => {
    try {
      await api('POST', `/api/rooms/${state.room.id}/paste`, { requestId: m.requestId, reply });
    } catch (err) {
      alert(err.message);
    }
  };
  $('.send', div).onclick = () => {
    const v = $('.reply', div).value.trim();
    if (!v) return $('.reply', div).focus();
    post(v);
  };
  $('.skip', div).onclick = () => post(null);
  refreshManualCard(div);
  return div;
}

function refreshManualCard(div) {
  const open = (state.status?.waiting || []).includes(div.dataset.request);
  div.classList.toggle('closed', !open);
  for (const e of div.querySelectorAll('.reply, .send, .skip, .copy')) e.disabled = !open;
  $('.done', div).textContent = open ? '' : '이 차례는 끝났어요.';
}

function messageEl(m) {
  if (m.kind === 'manual') return manualEl(m);
  const div = document.createElement('div');
  const kind = m.author.type === 'import' ? (m.author.id === 'import-user' ? 'user import' : 'import') : m.author.type;
  const bad =
    (m.kind === 'numcheck' && (m.checks || []).some((c) => c.ok === false)) || (m.kind === 'coverage' && (m.items || []).some((c) => !c.covered));
  div.className = `msg ${kind}${m.error ? ' error' : ''}${m.kind ? ' ' + m.kind : ''}${bad ? ' has-bad' : ''}`;
  if (m.author.type === 'agent') div.style.borderLeftColor = colorFor(m.author);
  div.innerHTML = `<div class="who"><span class="name"></span><span class="model"></span></div><div class="body"></div>`;
  const badge = m.debate
    ? ` · ${m.debate.position} · ${m.debate.round}라운드`
    : { plan: ' · 역할 분담', synthesis: ' · 종합', review: ' · 검수', fix: ' · 수정', adjudication: ' · 팀장 판정', verdict: ' · 심판 판정' }[m.kind] || '';
  $('.name', div).textContent = m.author.name + badge;
  if (m.author.type === 'agent') {
    $('.name', div).style.color = colorFor(m.author);
    $('.model', div).textContent = m.pasted ? '앱에서 붙여 넣음' : `${m.author.provider}/${m.author.model || '-'}${m.ms ? ` · ${(m.ms / 1000).toFixed(1)}s` : ''}`;
  }
  $('.body', div).textContent = m.content;
  if (m.images?.length) {
    const pics = document.createElement('div');
    pics.className = 'msg-images';
    for (const img of m.images) {
      const a = document.createElement('a');
      a.href = `/api/images/${img.id}`;
      a.target = '_blank';
      a.innerHTML = `<img alt="첨부 사진" loading="lazy" src="/api/images/${encodeURIComponent(img.id)}" />`;
      pics.appendChild(a);
    }
    div.appendChild(pics);
  }
  return div;
}

// Parallel answers to the same question sit side by side, with a merge / cross-check button.
function compareGroupEl(group) {
  const wrap = document.createElement('div');
  wrap.className = 'compare-group';
  wrap.dataset.group = group;
  wrap.innerHTML = `<div class="compare-head small muted">같은 질문에 대한 답 비교</div><div class="compare-cols"></div>
    <div class="compare-actions"><select class="synth-by" title="종합할 AI"></select><button class="synth">종합 · 교차검증</button></div>`;
  const sel = $('.synth-by', wrap);
  for (const p of state.room.participants.filter((x) => x.enabled)) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name;
    sel.appendChild(o);
  }
  if (state.room.leadId) sel.value = state.room.leadId;
  $('.synth', wrap).onclick = async () => {
    try {
      await api('POST', `/api/rooms/${state.room.id}/synthesize`, { group, by: sel.value });
    } catch (err) {
      alert(err.message);
    }
  };
  return wrap;
}

function placeMessage(box, m) {
  if (m.kind === 'parallel' && m.group) {
    let g = box.querySelector(`.compare-group[data-group="${m.group}"]`);
    if (!g) box.appendChild((g = compareGroupEl(m.group)));
    $('.compare-cols', g).appendChild(messageEl(m));
    return;
  }
  box.appendChild(messageEl(m));
}

function renderMessages() {
  const box = $('#messages');
  box.innerHTML = '';
  for (const m of state.room.messages) placeMessage(box, m);
  box.scrollTop = box.scrollHeight;
}

function appendMessage(m) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  placeMessage(box, m);
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

const saveMeta = async () => {
  if (!state.room) return;
  await api('PATCH', `/api/rooms/${state.room.id}`, { title: $('#room-title').value, topic: $('#room-topic').value });
  loadRooms();
};
$('#room-title').addEventListener('change', saveMeta);
$('#room-topic').addEventListener('change', saveMeta);

$('#delete-room').onclick = async () => {
  if (!state.room || !confirm('이 대화방을 삭제할까요?')) return;
  await api('DELETE', `/api/rooms/${state.room.id}`);
  state.es?.close();
  state.room = null;
  await loadRooms();
  showView('empty');
};

$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const content = $('#input').value.trim();
  if ((!content && !state.pending.length) || !state.room) return;
  try {
    await api('POST', `/api/rooms/${state.room.id}/messages`, { content, images: state.pending.map((p) => p.dataUrl) });
    $('#input').value = '';
    state.pending = [];
    renderAttachments();
  } catch (err) {
    alert(err.message);
  }
});
// ---------- pasted / attached pictures ----------
const MAX_PICS = 4;
function renderAttachments() {
  const box = $('#attachments');
  box.innerHTML = '';
  box.hidden = !state.pending.length;
  state.pending.forEach((p, i) => {
    const el = document.createElement('div');
    el.className = 'attachment';
    el.innerHTML = '<img alt="붙인 사진" /><button type="button" class="ghost" title="빼기">✕</button>';
    $('img', el).src = p.dataUrl;
    $('button', el).onclick = () => {
      state.pending.splice(i, 1);
      renderAttachments();
    };
    box.appendChild(el);
  });
}
function addPictures(files) {
  for (const file of files) {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) continue;
    if (state.pending.length >= MAX_PICS) return alert(`사진은 한 번에 ${MAX_PICS}장까지 붙일 수 있어요.`);
    if (file.size > 5 * 1024 * 1024) {
      alert('사진은 한 장에 5MB까지 붙일 수 있어요.');
      continue;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.pending.push({ dataUrl: reader.result });
      renderAttachments();
    };
    reader.readAsDataURL(file);
  }
}
$('#input').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) {
    e.preventDefault();
    addPictures(files);
  }
});
$('#composer').addEventListener('dragover', (e) => e.preventDefault());
$('#composer').addEventListener('drop', (e) => {
  const files = [...(e.dataTransfer?.files || [])];
  if (files.some((f) => f.type.startsWith('image/'))) {
    e.preventDefault();
    addPictures(files);
  }
});
$('#attach-input').addEventListener('change', (e) => {
  addPictures([...e.target.files]);
  e.target.value = '';
});

$('#input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});

$('#auto-start').onclick = async () => {
  const kickoff = $('#input').value.trim();
  try {
    await api('POST', `/api/rooms/${state.room.id}/auto`, { rounds: Number($('#auto-rounds').value), kickoff: kickoff || undefined });
    $('#input').value = '';
  } catch (err) {
    alert(err.message);
  }
};
$('#stop').onclick = () => api('POST', `/api/rooms/${state.room.id}/stop`);
// ---------- debate ----------
$('#debate-open').onclick = () => {
  const panel = $('#debate-panel');
  panel.hidden = !panel.hidden;
  if (panel.hidden) return;
  const sel = $('#debate-judge');
  sel.innerHTML = '<option value="">자동 (검수 AI나 남는 AI)</option>';
  for (const p of state.room.participants.filter((x) => x.enabled)) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name;
    sel.appendChild(o);
  }
  if (!$('#debate-topic').value) $('#debate-topic').value = $('#input').value.trim();
  $('#debate-topic').focus();
};
$('#debate-close').onclick = () => ($('#debate-panel').hidden = true);
$('#debate-panel').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('POST', `/api/rooms/${state.room.id}/debate`, {
      topic: $('#debate-topic').value.trim(),
      rounds: Number($('#debate-rounds').value) || 3,
      judgeId: $('#debate-judge').value || undefined,
      sides: $('#debate-sides').value.trim() || undefined,
    });
    $('#debate-panel').hidden = true;
    $('#debate-topic').value = '';
    if ($('#input').value.trim()) $('#input').value = '';
  } catch (err) {
    alert(err.message);
  }
});

$('#resume').onclick = async () => {
  try {
    await api('POST', `/api/rooms/${state.room.id}/resume`);
    $('#resume').hidden = true;
  } catch (err) {
    alert(err.message);
    $('#resume').hidden = true;
  }
};

// ---------- participants ----------
async function modelsFor(provider) {
  if (!state.modelCache[provider]) {
    state.modelCache[provider] = api('GET', `/api/providers/${provider}/models`).then((r) => r.models || []).catch(() => []);
  }
  return state.modelCache[provider];
}

function participantEl(p, i) {
  const el = $('#participant-tpl').content.firstElementChild.cloneNode(true);
  el.dataset.id = p.id || '';
  $('.p-color', el).value = p.color || '#6d8cff';
  $('.p-name', el).value = p.name || '';
  $('.p-enabled', el).checked = p.enabled !== false;
  $('.p-persona', el).value = p.persona || '';
  $('.p-role', el).value = p.role === 'reviewer' ? 'reviewer' : 'worker';
  $('.p-share', el).value = ['recent', 'minimal'].includes(p.share) ? p.share : 'all';
  $('.p-images', el).checked = p.shareImages !== false;
  const sel = $('.p-provider', el);
  for (const pr of state.providers) {
    const o = document.createElement('option');
    o.value = pr.id;
    o.textContent = pr.label + (pr.configured ? '' : pr.id.endsWith('-cli') ? ' (설치 안 됨)' : ' (키 없음)');
    sel.appendChild(o);
  }
  sel.value = p.provider || 'mock';
  const model = $('.p-model', el);
  const dl = $('datalist', el);
  dl.id = `models-${i}-${Math.random().toString(36).slice(2, 7)}`;
  model.setAttribute('list', dl.id);
  model.value = p.model || '';
  const fill = async () => {
    const pr = state.providers.find((x) => x.id === sel.value);
    model.placeholder = pr?.defaultModel || (sel.value.endsWith('-cli') ? 'CLI 기본 모델' : '모델 (비우면 첫 번째)');
    dl.innerHTML = '';
    for (const m of await modelsFor(sel.value)) {
      const o = document.createElement('option');
      o.value = m;
      dl.appendChild(o);
    }
  };
  sel.onchange = () => {
    model.value = '';
    fill();
  };
  fill();
  $('.p-remove', el).onclick = () => el.remove();
  el.dataset.auto = p.auto ? '1' : '';
  el.dataset.strengths = p.strengths || '';
  el.dataset.weaknesses = p.weaknesses || '';
  if (p.auto || p.strengths || p.weaknesses) {
    const info = document.createElement('div');
    info.className = 'muted small';
    info.textContent = `${p.auto ? '자동 참여' : ''}${p.auto && p.strengths ? ' · ' : ''}${p.strengths ? '강점: ' + p.strengths : ''}${p.weaknesses ? ' · 약점: ' + p.weaknesses : ''}`;
    $('.p-persona', el).before(info);
  }
  return el;
}

function renderParticipants() {
  const box = $('#participant-list');
  box.innerHTML = '';
  state.room.participants.forEach((p, i) => box.appendChild(participantEl(p, i)));
}

$('#add-participant').onclick = () => {
  const n = $$('#participant-list .participant').length;
  $('#participant-list').appendChild(participantEl({ name: `AI ${n + 1}`, provider: 'mock' }, n));
};

$('#save-participants').onclick = async () => {
  const participants = $$('#participant-list .participant').map((el) => {
    const provider = $('.p-provider', el).value;
    return {
      id: el.dataset.id || undefined,
      name: $('.p-name', el).value.trim() || 'AI',
      provider,
      model: $('.p-model', el).value.trim() || state.providers.find((x) => x.id === provider)?.defaultModel || '',
      persona: $('.p-persona', el).value,
      color: $('.p-color', el).value,
      enabled: $('.p-enabled', el).checked,
      role: $('.p-role', el).value,
      share: $('.p-share', el).value,
      shareImages: $('.p-images', el).checked,
      auto: el.dataset.auto === '1',
      strengths: el.dataset.strengths || '',
      weaknesses: el.dataset.weaknesses || '',
    };
  });
  const names = participants.map((p) => p.name);
  if (new Set(names).size !== names.length) return alert('참가자 이름이 겹치지 않게 해 주세요.');
  state.room = { ...state.room, ...(await api('PATCH', `/api/rooms/${state.room.id}`, { participants })) };
  renderParticipants();
  renderMessages();
  loadRooms();
};

// ---------- sessions ----------
async function loadSources() {
  const sources = await api('GET', '/api/sources');
  const sel = $('#source-filter');
  sel.length = 1;
  for (const s of sources) {
    const o = document.createElement('option');
    o.value = s.id;
    o.textContent = s.label;
    sel.appendChild(o);
  }
  $('#source-status').textContent = sources
    .filter((s) => s.kind !== 'upload')
    .map((s) => `${s.found ? '✓' : '–'} ${s.label}`)
    .join('  ');
  $('#source-status').title = sources.map((s) => `${s.label}: ${s.path}`).join('\n');
}

let searchTimer;
// quiet = background refresh: no spinner, and the list is only redrawn when something changed.
let lastSessionSig = '';
async function loadSessions({ quiet = false } = {}) {
  const params = new URLSearchParams();
  if ($('#source-filter').value) params.set('source', $('#source-filter').value);
  if ($('#session-search').value) params.set('q', $('#session-search').value);
  const ul = $('#session-list');
  if (!quiet) ul.innerHTML = '<li class="muted">불러오는 중…</li>';
  const list = await api('GET', `/api/sessions?${params}`);
  const sig = params + '|' + list.map((s) => `${s.id}:${s.messageCount}:${s.updatedAt}`).join(',');
  if (quiet && sig === lastSessionSig) return;
  const prev = new Map((state.sessionList || []).map((s) => [s.id, s.messageCount]));
  lastSessionSig = sig;
  state.sessionList = list;
  const scroll = ul.scrollTop;
  ul.innerHTML = list.length ? '' : '<li class="muted">세션이 없습니다</li>';
  for (const s of list.slice(0, 500)) {
    const li = document.createElement('li');
    li.dataset.id = s.id;
    li.className = state.sessionId === s.id ? 'active' : '';
    li.innerHTML = `<div><span class="badge"></span><span class="name"></span></div><div class="meta"></div>`;
    $('.badge', li).textContent = (SOURCE_LABEL[s.source] || s.source) + (s.device ? ` · ${s.device}` : '');
    $('.name', li).textContent = s.title;
    const fresh = quiet && prev.size && prev.get(s.id) !== s.messageCount ? ' · 새 메시지' : '';
    $('.meta', li).textContent = `${s.project ? s.project + ' · ' : ''}${s.messageCount}개 · ${fmtTime(s.updatedAt)}${fresh}`;
    li.onclick = () => openSession(s.id);
    ul.appendChild(li);
  }
  ul.scrollTop = scroll;
  // Keep the open session live too.
  const open = list.find((s) => s.id === state.sessionId);
  if (quiet && open && prev.get(open.id) !== open.messageCount && !$('#view-session').classList.contains('hidden')) {
    openSession(open.id, { keepScroll: true });
  }
}
$('#source-filter').onchange = () => loadSessions();
$('#session-search').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadSessions(), 250);
};

// Auto-refresh: rescan local session folders every 5s while the tab is visible.
const sessionsTabActive = () => !$('#side-sessions').classList.contains('hidden');
setInterval(() => {
  if (document.visibilityState === 'visible' && sessionsTabActive()) loadSessions({ quiet: true }).catch(() => {});
}, 5000);
window.addEventListener('focus', () => sessionsTabActive() && loadSessions({ quiet: true }).catch(() => {}));

async function openSession(id, { keepScroll = false } = {}) {
  state.sessionId = id;
  $$('#session-list li').forEach((x) => x.classList.toggle('active', x.dataset.id === id));
  const s = await api('GET', `/api/sessions/${id}`);
  showView('session');
  $('#session-title').textContent = s.title;
  $('#session-meta').textContent = `${SOURCE_LABEL[s.source] || s.source}${s.project ? ' · ' + s.project : ''} · ${s.messageCount}개 메시지 · ${fmtTime(s.startedAt)}`;
  const box = $('#session-messages');
  box.innerHTML = '';
  for (const m of s.messages) {
    box.appendChild(
      messageEl({ author: { type: m.role === 'user' ? 'human' : 'system-ai', name: m.role === 'user' ? 'User' : SOURCE_LABEL[s.source] || 'AI' }, content: m.content }),
    );
  }
  box.scrollTop = keepScroll ? box.scrollHeight : 0;
}

$('#session-to-room').onclick = async () => {
  if (!state.sessionId) return;
  const room = await api('POST', `/api/sessions/${state.sessionId}/to-room`, {
    participants: [
      { name: 'Mock-A', provider: 'mock', model: 'echo' },
      { name: 'Mock-B', provider: 'mock', model: 'echo' },
    ],
  });
  $('.tabs button[data-tab="rooms"]').click();
  await loadRooms();
  openRoom(room.id);
};

$('#upload-input').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const r = await api('POST', `/api/sessions/upload?name=${encodeURIComponent(file.name)}`, file, true);
    alert(`${r.conversations}개 대화를 가져왔습니다.`);
    loadSessions();
  } catch (err) {
    alert('가져오기 실패: ' + err.message);
  }
  e.target.value = '';
};

// ---------- settings ----------
async function loadSettings() {
  const s = await api('GET', '/api/settings');
  $('#custom-sources').value = (s.CUSTOM_SOURCES || []).map((c) => `${c.label} | ${c.path}`).join('\n');
  for (const input of $$('#settings-form input')) {
    input.value = s[input.name] || '';
    if (s[input.name + '_fromEnv']) input.placeholder = '환경 변수에서 사용 중';
  }
  state.providers = await api('GET', '/api/providers');
  const ul = $('#provider-status');
  ul.innerHTML = '';
  for (const p of state.providers) {
    const li = document.createElement('li');
    li.textContent = `${p.configured ? '✓' : '–'} ${p.label}${p.free ? ' · 무료 가능' : ''}${p.defaultModel ? `  (기본 모델: ${p.defaultModel})` : ''}`;
    ul.appendChild(li);
  }
}
$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  body.CUSTOM_SOURCES = $('#custom-sources')
    .value.split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [a, b] = line.includes('|') ? line.split('|') : ['', line];
      return { label: a.trim(), path: b.trim() };
    });
  try {
    await api('PUT', '/api/settings', body);
  } catch (err) {
    return alert(err.message);
  }
  loadSources();
  state.modelCache = {};
  $('#settings-saved').textContent = '저장됨';
  setTimeout(() => ($('#settings-saved').textContent = ''), 1500);
  loadSettings();
});

// ---------- account sync ----------
let syncChangedAt; // undefined until the first poll
async function loadSync() {
  const s = await api('GET', '/api/sync');
  $('#sync-out').classList.toggle('hidden', s.signedIn);
  $('#sync-in').classList.toggle('hidden', !s.signedIn);
  if (!s.signedIn) return s;
  $('#sync-user').textContent = s.username;
  $('#sync-device').textContent = s.deviceName;
  $('#sync-opt-sessions').checked = s.options.sessions;
  $('#sync-opt-secrets').checked = s.options.secrets;
  $('#sync-status').textContent = s.syncing
    ? '동기화 중…'
    : s.lastError
      ? `동기화 오류: ${s.lastError}`
      : `${s.lastSyncAt ? '마지막 동기화 ' + fmtTime(s.lastSyncAt) : '아직 동기화 전'}${s.pending ? ` · 보낼 변경 ${s.pending}개` : ''} · ${s.server}`;
  return s;
}
async function loadSyncDevices() {
  const ul = $('#sync-devices');
  try {
    const { devices } = await api('GET', '/api/sync/devices');
    ul.innerHTML = '';
    for (const d of devices) {
      const li = document.createElement('li');
      li.textContent = `${d.name}${d.current ? ' (이 기기)' : ''} · 마지막 접속 ${fmtTime(d.lastSeenAt || d.createdAt)}`;
      if (!d.current) {
        const b = document.createElement('button');
        b.textContent = '연결 끊기';
        b.onclick = async () => {
          if (!confirm(`${d.name} 기기의 로그인을 끊을까요? 그 기기의 데이터는 그대로 남아요.`)) return;
          await api('DELETE', `/api/sync/devices/${d.id}`).catch((err) => alert(err.message));
          loadSyncDevices();
        };
        li.appendChild(b);
      }
      ul.appendChild(li);
    }
  } catch (err) {
    ul.innerHTML = `<li class="muted">기기 목록을 불러오지 못했어요: ${err.message}</li>`;
  }
}
$('#sync-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const action = e.submitter?.dataset.action || 'login';
  const body = Object.fromEntries(new FormData(e.target));
  $('#sync-msg').textContent = action === 'signup' ? '계정 만드는 중… (키 생성에 몇 초 걸려요)' : '로그인 중…';
  try {
    await api('POST', `/api/sync/${action}`, body);
    e.target.password.value = '';
    $('#sync-msg').textContent = '';
    await loadSync();
    loadSyncDevices();
    loadRooms();
  } catch (err) {
    $('#sync-msg').textContent = err.message;
  }
});
$('#sync-password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!confirm('비밀번호를 바꾸면 다른 기기는 모두 로그아웃돼요. 계속할까요?')) return;
  $('#sync-password-msg').textContent = '바꾸는 중…';
  try {
    await api('POST', '/api/sync/password', Object.fromEntries(new FormData(e.target)));
    e.target.reset();
    $('#sync-password-msg').textContent = '바꿨어요. 다른 기기에서 새 비밀번호로 다시 로그인하세요';
    loadSync();
    loadSyncDevices();
  } catch (err) {
    $('#sync-password-msg').textContent = err.message;
  }
});
$('#sync-now').onclick = async () => {
  $('#sync-status').textContent = '동기화 중…';
  await api('POST', '/api/sync/now').catch((err) => alert(err.message));
  await loadSync();
  loadRooms();
  loadSyncDevices();
};
$('#sync-logout').onclick = async () => {
  if (!confirm('이 기기에서 로그아웃할까요? 이 기기의 대화는 그대로 남고, 더 이상 다른 기기와 주고받지 않아요.')) return;
  await api('POST', '/api/sync/logout');
  loadSync();
};
for (const k of ['sessions', 'secrets']) {
  $(`#sync-opt-${k}`).onchange = async (e) => {
    await api('PUT', '/api/sync/options', { [k]: e.target.checked }).catch((err) => alert(err.message));
    loadSync();
  };
}
// Pick up rooms created or changed on other devices.
setInterval(async () => {
  if (document.visibilityState !== 'visible') return;
  const s = await api('GET', '/api/sync').catch(() => null);
  if (!s?.signedIn) return;
  if (syncChangedAt !== undefined && s.changedAt !== syncChangedAt) loadRooms();
  syncChangedAt = s.changedAt;
  if (!$('#view-settings').classList.contains('hidden')) loadSync();
}, 5000);

// ---------- boot ----------
(async () => {
  state.providers = await api('GET', '/api/providers');
  await loadRooms();
  loadSources();
})();

// ---------- AI 연결 도우미 ----------
let setupNeed = 'free';
const COST_LABEL = { free: '완전 무료', 'free-quota': '무료 (할당량)', paid: '유료' };
const STATUS_LABEL = { ready: '사용 가능', 'needs-login': '로그인 필요', 'needs-key': '키 필요', 'needs-setup': '모델 필요', 'not-installed': '설치 필요' };

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

async function addToCurrentRoom(item) {
  if (!state.room) return alert('먼저 대화방을 열어 주세요.');
  const existing = state.room.participants;
  const base = item.roomName || NICE_NAMES[item.id] || item.name;
  let name = base;
  for (let i = 2; existing.some((p) => p.name === name); i++) name = `${base} ${i}`;
  const participants = [
    ...existing,
    { name, provider: item.provider || item.id, model: item.defaultModel || '', strengths: item.strengths || '', weaknesses: item.weaknesses || '', role: item.role || 'worker', share: item.share || 'all' },
  ];
  state.room = { ...state.room, ...(await api('PATCH', `/api/rooms/${state.room.id}`, { participants })) };
  renderParticipants();
  loadRooms();
  return name;
}

function setupCard(item) {
  const card = el('div', 'card' + (item.fits ? '' : ' dim'));
  const head = el('div', 'row between');
  head.appendChild(el('h4', '', item.name));
  const badges = el('div', 'badges');
  badges.appendChild(el('span', 'badge ' + (item.status === 'ready' ? 'ok' : 'warn'), STATUS_LABEL[item.status] || item.status));
  badges.appendChild(el('span', 'badge ' + (item.cost === 'paid' ? 'paid' : 'free'), COST_LABEL[item.cost]));
  badges.appendChild(el('span', 'badge', item.where === 'local' ? '내 컴퓨터' : '클라우드'));
  head.appendChild(badges);
  card.appendChild(head);
  if (item.reason) card.appendChild(el('div', 'reason', '추천: ' + item.reason));
  card.appendChild(el('div', 'small', item.summary));
  if (item.strengths) card.appendChild(el('div', 'muted small', '잘하는 일: ' + item.strengths));
  if (item.weaknesses) card.appendChild(el('div', 'muted small', '약점: ' + item.weaknesses));
  card.appendChild(el('div', 'muted small', item.detail));

  if (item.status !== 'ready' || item.kind === 'local') {
    for (const st of item.steps) {
      const row = el('div', 'step');
      row.appendChild(el('span', '', st.text));
      if (st.command) {
        row.appendChild(el('code', '', st.command));
        const copy = el('button', 'ghost small', '복사');
        copy.onclick = async () => {
          await navigator.clipboard?.writeText(st.command).catch(() => {});
          copy.textContent = '복사됨';
          setTimeout(() => (copy.textContent = '복사'), 1200);
        };
        row.appendChild(copy);
      }
      if (st.link) {
        const a = el('a', '', '열기 ↗');
        a.href = st.link;
        a.target = '_blank';
        a.rel = 'noopener';
        row.appendChild(a);
      }
      card.appendChild(row);
    }
  }

  const result = el('div', 'result');
  const actions = el('div', 'actions');
  const test = async () => {
    result.className = 'result muted';
    result.textContent = '테스트 중… (CLI는 수십 초 걸릴 수 있어요)';
    const r = await api('POST', `/api/providers/${item.id}/test`, {});
    result.className = 'result' + (r.ok ? '' : ' err');
    result.textContent = r.ok ? `✓ 연결됨 (${(r.ms / 1000).toFixed(1)}초): ${r.reply}` : `✗ ${r.error}`;
    return r.ok;
  };
  if (item.keyName) {
    const input = el('input');
    input.placeholder = item.status === 'ready' ? '새 키로 바꾸려면 붙여 넣기' : '여기에 키 붙여 넣기';
    input.autocomplete = 'off';
    const save = el('button', 'primary', '저장하고 테스트');
    save.onclick = async () => {
      if (!input.value.trim()) return input.focus();
      await api('PUT', '/api/settings', { [item.keyName]: input.value.trim() });
      input.value = '';
      state.modelCache = {};
      const ok = await test();
      if (ok) setTimeout(loadSetup, 1500);
    };
    actions.append(input, save);
  }
  if ((item.status === 'ready' || item.status === 'needs-login') && item.kind !== 'manual') {
    const t = el('button', 'ghost', '연결 테스트');
    t.onclick = test;
    actions.appendChild(t);
  }
  if (item.status === 'ready' && state.room) {
    const add = el('button', 'ghost', '지금 대화방에 추가');
    add.onclick = async () => {
      const name = await addToCurrentRoom(item);
      if (name) result.textContent = `"${state.room.title}" 방에 ${name}(으)로 추가했어요.`;
    };
    actions.appendChild(add);
  }
  card.append(actions, result);
  return card;
}

async function loadSetup() {
  const box = $('#setup-cards');
  box.innerHTML = '<div class="muted small">이 컴퓨터를 확인하는 중…</div>';
  const items = await api('GET', `/api/setup?need=${setupNeed}`);
  box.innerHTML = '';
  for (const item of items) box.appendChild(setupCard(item));
  state.providers = await api('GET', '/api/providers');
}

$$('#need-tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    setupNeed = b.dataset.need;
    $$('#need-tabs button').forEach((x) => x.classList.toggle('active', x === b));
    loadSetup();
  }),
);

$('#open-setup').onclick = () => $('.tabs button[data-tab="settings"]').click();

// ---------- room mode / lead / auto participants ----------
function renderRoomControls() {
  const r = state.room;
  if (!r) return;
  $('#room-mode').value = r.mode || 'lead';
  $('#room-auto').checked = r.autoParticipants !== false;
  $('#room-numcheck').checked = r.numberCheck !== false;
  $('#room-coverage').checked = r.coverageCheck !== false;
  $('#room-when').value = r.respondWhen === 'mention' ? 'mention' : 'always';
  $('#room-followup').value = r.followUpRounds || 0;
  const sel = $('#room-lead');
  sel.innerHTML = '';
  const auto = document.createElement('option');
  auto.value = '';
  auto.textContent = '자동 (가장 강한 AI)';
  sel.appendChild(auto);
  for (const p of r.participants.filter((x) => x.enabled && x.role !== 'reviewer')) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name;
    sel.appendChild(o);
  }
  sel.value = r.participants.some((p) => p.id === r.leadId) ? r.leadId : '';
  sel.disabled = $('#room-mode').value === 'all';
}
const saveRoomControls = async () => {
  if (!state.room) return;
  const body = {
    mode: $('#room-mode').value,
    leadId: $('#room-lead').value || null,
    autoParticipants: $('#room-auto').checked,
    numberCheck: $('#room-numcheck').checked,
    coverageCheck: $('#room-coverage').checked,
    respondWhen: $('#room-when').value,
    followUpRounds: Number($('#room-followup').value) || 0,
  };
  state.room = { ...state.room, ...(await api('PATCH', `/api/rooms/${state.room.id}`, body)) };
  if (body.autoParticipants) state.room = { ...state.room, ...(await api('GET', `/api/rooms/${state.room.id}`)) };
  renderParticipants();
  renderRoomControls();
};
['#room-mode', '#room-lead', '#room-auto', '#room-when', '#room-followup', '#room-numcheck', '#room-coverage'].forEach((id) => $(id).addEventListener('change', saveRoomControls));

// Other rooms keep running in the background: refresh their status in the list.
setInterval(() => {
  if (document.visibilityState === 'visible' && !$('#room-list').closest('[hidden]')) loadRooms().catch(() => {});
}, 5000);
