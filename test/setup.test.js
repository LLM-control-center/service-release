import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setupStatus, recommend } from '../src/setup.js';
import { createApp } from '../server.js';

test('setup status detects keys, CLI installs and logins', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
  const bin = path.join(home, 'gemini');
  fs.writeFileSync(bin, '#!/bin/sh\necho hi\n', { mode: 0o755 });
  const settings = { GEMINI_CLI_PATH: bin, CODEX_CLI_PATH: path.join(home, 'none'), GROQ_API_KEY: 'gsk_x', OLLAMA_BASE_URL: 'http://127.0.0.1:9' };
  let items = await setupStatus(settings, { home });
  const by = (id) => items.find((i) => i.id === id);
  assert.equal(by('gemini-cli').status, 'needs-login');
  assert.equal(by('codex-cli').status, 'not-installed');
  assert.equal(by('groq').status, 'ready');
  assert.equal(by('openrouter').status, 'needs-key');
  assert.equal(by('ollama').status, 'not-installed');
  assert.equal(by('huggingface').cost, 'paid');

  fs.mkdirSync(path.join(home, '.gemini'));
  fs.writeFileSync(path.join(home, '.gemini', 'oauth_creds.json'), '{}');
  items = await setupStatus(settings, { home });
  assert.equal(items.find((i) => i.id === 'gemini-cli').status, 'ready');

  const free = recommend(items, 'free');
  assert.deepEqual(free.slice(0, 2).map((i) => i.id).sort(), ['gemini-cli', 'groq']); // ready + free first
  assert.ok(free.filter((i) => i.cost === 'paid').every((i) => !i.fits));
  const local = recommend(items, 'local');
  assert.equal(local.find((i) => i.fits).id, 'ollama');
});

test('provider test endpoint reports success and failure', async () => {
  const { server } = createApp({
    available: async () => [],
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'd-')),
    chatFn: async (provider) => {
      if (provider === 'groq') throw new Error('401 invalid key');
      return '안녕하세요!';
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await (await fetch(`${base}/api/providers/gemini-cli/test`, { method: 'POST' })).json();
    assert.equal(ok.ok, true);
    assert.equal(ok.reply, '안녕하세요!');
    const bad = await (await fetch(`${base}/api/providers/groq/test`, { method: 'POST' })).json();
    assert.deepEqual(bad, { ok: false, error: '401 invalid key' });
    const setup = await (await fetch(`${base}/api/setup?need=local`)).json();
    assert.ok(Array.isArray(setup) && setup.length >= 10);
    const models = await (await fetch(`${base}/api/providers/claude-cli/models`)).json();
    assert.deepEqual(models.models, ['sonnet', 'opus', 'haiku']);
  } finally {
    server.close();
  }
});
