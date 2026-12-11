import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionLibrary } from '../src/importers/index.js';
import { parseExportFile } from '../src/importers/exports.js';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const home = path.join(fx, 'home');

test('Claude Code: text only, tool results and thinking skipped, summary as title', () => {
  const lib = new SessionLibrary({ home, importsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'imp-')) });
  const [s] = lib.list({ source: 'claude-code' });
  assert.equal(s.title, 'Fix login bug');
  assert.equal(s.project, '/Users/me/app');
  const full = lib.get(s.id);
  assert.deepEqual(
    full.messages.map((m) => m.role),
    ['user', 'assistant', 'assistant'],
  );
  assert.match(full.messages[1].content, /파일을 볼게요\.\n🔧 Read/);
});

test('Codex: environment context dropped, cwd picked up', () => {
  const lib = new SessionLibrary({ home, importsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'imp-')) });
  const [s] = lib.list({ source: 'codex' });
  assert.equal(s.project, '/Users/me/api');
  assert.equal(s.title, '테스트 추가해줘');
  assert.equal(lib.get(s.id).messages.length, 2);
});

test('Gemini CLI session file', () => {
  const lib = new SessionLibrary({ home, importsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'imp-')) });
  const [s] = lib.list({ source: 'gemini-cli' });
  assert.equal(s.project, 'abc123');
  assert.deepEqual(lib.get(s.id).messages.map((m) => m.content), ['안녕 제미나이', '안녕하세요!']);
});

test('ChatGPT + Claude.ai export: active branch only', () => {
  const convs = parseExportFile(JSON.parse(fs.readFileSync(path.join(fx, 'chatgpt-export.json'), 'utf8')));
  assert.equal(convs.length, 2);
  assert.deepEqual(convs[0].messages.map((m) => m.content), ['도쿄 3일 일정 짜줘', '1일차: 아사쿠사', '좋아']);
  assert.equal(convs[1].source, 'claude-ai');
  assert.equal(convs[1].messages[0].role, 'user');
});

test('upload then list/get; ids cannot escape known folders', () => {
  const importsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-'));
  const lib = new SessionLibrary({ home, importsDir });
  const r = lib.saveUpload('conversations.json', fs.readFileSync(path.join(fx, 'chatgpt-export.json')));
  assert.equal(r.conversations, 2);
  const uploaded = lib.list({ source: 'upload' });
  assert.equal(uploaded.length, 2);
  assert.equal(lib.get(uploaded[0].id).messages.length > 0, true);
  const evil = Buffer.from('claude-code|/etc/passwd').toString('base64url');
  assert.equal(lib.get(evil), null);
  assert.throws(() => lib.saveUpload('x.json', Buffer.from('{"foo":1}')));
  assert.equal(fs.readdirSync(importsDir).length, 1); // rejected file not kept
});

test('Copilot CLI, pi and OpenCode sessions', () => {
  const lib = new SessionLibrary({ home, importsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'imp-')) });
  const [cp] = lib.list({ source: 'copilot-cli' });
  assert.equal(cp.project, '/Users/me/web');
  assert.deepEqual(lib.get(cp.id).messages.map((m) => m.role), ['user', 'assistant']);

  const [p] = lib.list({ source: 'pi' });
  assert.equal(p.project, '/Users/me/pi');
  const pm = lib.get(p.id).messages;
  assert.equal(pm.length, 2);
  assert.match(pm[1].content, /확인할게요\n🔧 bash/);

  const [oc] = lib.list({ source: 'opencode' });
  assert.equal(oc.title, 'API 설계');
  assert.deepEqual(lib.get(oc.id).messages.map((m) => m.content), ['REST로 할까?', '네, REST가 좋아요.\n🔧 read']);
});

test('custom folders use the generic parser and stay inside registered roots', () => {
  const lib = new SessionLibrary({
    home,
    importsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'imp-')),
    customSources: () => [{ label: 'Muse', path: path.join(fx, 'custom', 'museapp') }],
  });
  assert.ok(lib.sources().some((s) => s.kind === 'custom' && s.label === 'Muse' && s.found));
  const list = lib.list({ source: 'custom-0' });
  assert.equal(list.length, 1); // config.json has no messages
  assert.equal(list[0].title, 'Muse 아이디어');
  assert.equal(list[0].source, 'Muse');
  assert.deepEqual(lib.get(list[0].id).messages.map((m) => m.role), ['user', 'assistant']);
  const evil = Buffer.from(`custom|${path.join(fx, 'chatgpt-export.json')}`).toString('base64url');
  assert.equal(lib.get(evil), null);
});

test('uploading an unknown JSONL chat log falls back to the generic parser', () => {
  const lib = new SessionLibrary({ home, importsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'imp-')) });
  const r = lib.saveUpload('log.jsonl', Buffer.from('{"role":"user","content":"hi"}\n{"role":"assistant","content":"hello"}\n'));
  assert.equal(r.conversations, 1);
  const [s] = lib.list({ source: 'upload' });
  assert.equal(s.messageCount, 2);
});
