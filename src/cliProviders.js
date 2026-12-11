import { safeModelName } from './security.js';
// Participants backed by AI CLIs the user is already logged in to.
// No API key needed: each CLI uses its own login (e.g. Gemini CLI with a
// personal Google account has a free daily quota, Codex CLI works on
// ChatGPT Free with low limits, Claude Code needs a Pro/Max login).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TIMEOUT_MS = Number(process.env.LLMCC_CLI_TIMEOUT_MS || 180000);

// Room transcript → one plain-text prompt, since these CLIs take a single prompt.
export function flattenPrompt({ system, messages }) {
  const lines = [];
  if (system) lines.push('[지침]', system, '');
  lines.push('[지금까지의 대화]');
  for (const m of messages) {
    const pics = m.images?.length ? `\n(사진 ${m.images.length}장이 첨부되어 있지만 이 연결 방식으로는 볼 수 없습니다)` : '';
    lines.push((m.role === 'assistant' ? `[나(당신)]: ${m.content}` : m.content) + pics);
  }
  lines.push('', '위 대화에 이어서 당신의 다음 발언 하나만 출력하세요. 파일을 읽거나 수정하거나 명령을 실행하지 말고, 설명이나 이름 접두어 없이 발언 내용만 쓰세요.');
  return lines.join('\n');
}

function which(bin) {
  if (bin.includes('/')) return fs.existsSync(bin) ? bin : null;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const full = path.join(dir, bin);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

// Empty scratch dir so a CLI agent never runs inside the user's projects.
function workspace() {
  const dir = path.join(os.tmpdir(), 'llmcc-cli-workspace');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function run(bin, args, { input, timeoutMs = TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('취소됨'));
    const child = spawn(bin, args, { cwd: workspace(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    // Stop pressed or the room's time limit hit: end the CLI process too.
    signal?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${path.basename(bin)} 응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`${bin} 실행 실패: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${path.basename(bin)} 종료 코드 ${code}: ${(err || out).trim().slice(-500)}`));
    });
    child.stdin.end(input ?? '');
  });
}

function cliProvider({ label, bin, pathKey, defaultModel, models, args, readOutput, free = true }) {
  const resolve = (s) => which(s[pathKey] || process.env[pathKey] || bin);
  return {
    label,
    defaultModel,
    free,
    configured: (s) => !!resolve(s),
    async chat(req, s) {
      const exe = resolve(s);
      if (!exe) throw new Error(`${bin} 명령을 찾지 못했습니다. 설치 후 로그인하거나 설정에서 경로를 지정하세요.`);
      const prompt = flattenPrompt(req);
      const { argv, input, outFile } = args(prompt, safeModelName(req.model));
      const stdout = await run(exe, argv, { input, signal: req.signal });
      return readOutput ? readOutput(stdout, outFile) : stdout.trim();
    },
    async listModels() {
      return models;
    },
  };
}

export const geminiCli = cliProvider({
  label: 'Gemini CLI (Google 로그인, 무료 할당량)',
  bin: 'gemini',
  pathKey: 'GEMINI_CLI_PATH',
  defaultModel: '',
  models: [],
  // -p runs headless with the given prompt.
  // plan = read-only: the CLI may read and think but never edits files or runs commands.
  args: (prompt, model) => ({ argv: ['--approval-mode', 'plan', ...(model ? ['-m', model] : []), '-p', prompt] }),
});

export const codexCli = cliProvider({
  label: 'Codex CLI (ChatGPT 로그인, Free 포함)',
  bin: 'codex',
  pathKey: 'CODEX_CLI_PATH',
  defaultModel: '',
  models: [],
  args: (prompt, model) => {
    const outFile = path.join(os.tmpdir(), `llmcc-codex-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    return {
      // With no PROMPT argument, codex exec reads the instructions from stdin.
      argv: ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--output-last-message', outFile, ...(model ? ['-m', model] : [])],
      input: prompt,
      outFile,
    };
  },
  readOutput: (stdout, outFile) => {
    try {
      const text = fs.readFileSync(outFile, 'utf8').trim();
      fs.rmSync(outFile, { force: true });
      if (text) return text;
    } catch {
      /* fall back to stdout */
    }
    return stdout.trim();
  },
});

export const claudeCli = cliProvider({
  label: 'Claude Code CLI (Claude Pro/Max 로그인)',
  free: false, // Claude Code is not included in the free Claude plan
  bin: 'claude',
  pathKey: 'CLAUDE_CLI_PATH',
  defaultModel: '',
  models: ['sonnet', 'opus', 'haiku'],
  // -p with the prompt on stdin; text output only; no built-in tools.
  args: (prompt, model) => ({ argv: ['-p', '--output-format', 'text', ...(model ? ['--model', model] : []), '--tools', ''], input: prompt }),
});
